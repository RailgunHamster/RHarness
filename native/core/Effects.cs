using System.Globalization;
using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;

namespace RHarness.Core;

/// <summary>Signals that an effect cannot run right now (paused or no worker slot); it is rescheduled without a failure.</summary>
public sealed class Later : Exception
{
    public Later() { }
    public Later(string message) : base(message) { }
}

/// <summary>How one effect kind runs, its concurrency limit, retry backoff, ordering and health quietness.</summary>
public sealed class EffectHandler
{
    public Func<JsonNode, string, Task> Run { get; init; } = (_, _) => Task.CompletedTask;
    public Func<int> Limit { get; init; } = () => 1;
    public int RetryInitialMs { get; init; } = 2000;
    public int RetryMaxMs { get; init; } = 60_000;
    /// <summary>Effects run one at a time in queue order; a failed one holds back later rows of the same kind.</summary>
    public bool Ordered { get; init; }
    /// <summary>Repeated failures do not mark the kind's health entry as error.</summary>
    public bool Quiet { get; init; }
}

/// <summary>
/// Durable SQLite-backed queue that persists side effects inside command transactions and dispatches them after commit.
/// Coordinates per-kind handlers, concurrency limits, exponential backoff and health reporting for MasterAssessor,
/// DshExecutor, Sessions and Outbox.
/// </summary>
public sealed class Effects
{
    /// <summary>Consecutive failures before an effect kind reports an error, matching the Sources poll failure threshold.</summary>
    public const int FailuresBeforeError = 3;

    private sealed class Row
    {
        public string Key = "";
        public string Value = "";
        public long Seq;
        public long Generation;
        public long Attempts;
        public long Due;
    }

    private readonly Store _store;
    private readonly HealthBoard _board;
    private readonly Func<long> _now;
    private readonly Dictionary<string, EffectHandler> _handlers = new();
    private readonly Dictionary<string, IHealthEntry> _health = new();
    private readonly HashSet<Task> _tasks = new();
    private readonly Dictionary<Task, (string Kind, string Key)> _taskMeta = new();
    private readonly HashSet<string> _broken = new();
    private readonly object _gate = new();
    private long _seq;
    private bool _started;
    private bool _stopped;

    public Effects(Store store, HealthBoard board, Func<long>? now = null)
    {
        _store = store;
        _board = board;
        _now = now ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        _seq = ScalarLong("SELECT IFNULL(MAX(seq), 0) AS seq FROM effect");
    }

    private SqliteCommand RawCommand(string sql, params (string Name, object? Value)[] parameters)
    {
        var command = _store.Db.CreateCommand();
        command.CommandText = sql;
        foreach (var (name, value) in parameters) command.Parameters.AddWithValue(name, value ?? DBNull.Value);
        return command;
    }

    private int Exec(string sql, params (string Name, object? Value)[] parameters)
        => _store.WithLock(() =>
        {
            using var command = RawCommand(sql, parameters);
            return command.ExecuteNonQuery();
        });

    private long ScalarLong(string sql, params (string Name, object? Value)[] parameters)
        => _store.WithLock(() =>
        {
            using var command = RawCommand(sql, parameters);
            var result = command.ExecuteScalar();
            return result is null or DBNull ? 0 : Convert.ToInt64(result, CultureInfo.InvariantCulture);
        });

    private object? Scalar(string sql, params (string Name, object? Value)[] parameters)
        => _store.WithLock(() =>
        {
            using var command = RawCommand(sql, parameters);
            return command.ExecuteScalar();
        });

    private List<Row> QueryRows(string sql, params (string Name, object? Value)[] parameters)
        => _store.WithLock(() =>
        {
            using var command = RawCommand(sql, parameters);
            using var reader = command.ExecuteReader();
            var rows = new List<Row>();
            while (reader.Read())
            {
                rows.Add(new Row
                {
                    Key = reader.GetString(0),
                    Value = reader.GetString(1),
                    Seq = reader.GetInt64(2),
                    Generation = reader.GetInt64(3),
                    Attempts = reader.GetInt64(4),
                    Due = reader.GetInt64(5),
                });
            }
            return rows;
        });

    /// <summary>Upserts an effect in the caller's transaction, coalescing with any waiting row of the same kind and key.</summary>
    public void Enqueue<T>(string kind, string key, T payload)
    {
        var now = _now();
        var sequence = Interlocked.Increment(ref _seq);
        Exec("""
            INSERT INTO effect (kind, key, value, seq, due, since) VALUES (@kind, @key, @value, @seq, @due, @since)
            ON CONFLICT(kind, key) DO UPDATE SET value = excluded.value, generation = generation + 1, attempts = 0,
              error = '', due = excluded.due
            """, ("@kind", kind), ("@key", key), ("@value", StoreJson.Serialize(payload)), ("@seq", sequence),
            ("@due", now), ("@since", JsDate.ToIso(now)));
        Kick();
    }

    public void Handle(string kind, EffectHandler handler)
    {
        lock (_gate)
        {
            if (_handlers.ContainsKey(kind)) throw new InvalidOperationException($"The {kind} effects already have a handler");
            _health[kind] = _board.Claim(kind);
            if (handler.Ordered)
            {
                // Ordered kinds run one at a time.
                var limit = handler.Limit;
                handler = new EffectHandler
                {
                    Run = handler.Run,
                    Limit = () => Math.Min(1, limit()),
                    RetryInitialMs = handler.RetryInitialMs,
                    RetryMaxMs = handler.RetryMaxMs,
                    Ordered = true,
                    Quiet = handler.Quiet,
                };
            }
            _handlers[kind] = handler;
        }
        Report(kind);
        Kick();
    }

    public bool Pending(string kind, string? key = null)
    {
        lock (_gate)
        {
            if (key is null)
                return Scalar("SELECT 1 FROM effect WHERE kind = @kind LIMIT 1", ("@kind", kind)) is not (null or DBNull);
            return Scalar("SELECT 1 FROM effect WHERE kind = @kind AND key = @key LIMIT 1", ("@kind", kind), ("@key", key)) is not (null or DBNull);
        }
    }

    /// <summary>Drops a queued row by kind and key; if it is already running, that attempt finishes normally.</summary>
    public void Cancel(string kind, string key)
    {
        Exec("DELETE FROM effect WHERE kind = @kind AND key = @key", ("@kind", kind), ("@key", key));
        _store.AfterCommit(() => Report(kind));
    }

    public void Start()
    {
        lock (_gate) _started = true;
        Kick();
    }

    /// <summary>
    /// Dispatches due effects now, or after the current Store transaction commits when inside one.
    /// Dispatch starts attempts asynchronously while its own bookkeeping and SQLite access are serialized.
    /// </summary>
    public void Kick()
    {
        // Inside a transacton the effect row is not committed yet; run after the outermost commit, like the TS microtask.
        if (_store.Depth > 0)
        {
            _store.AfterCommit(Kick);
            return;
        }
        Dispatch();
    }

    /// <summary>Resolves once no effect of kind (or of any kind) is running and none can start because none is due or limit has no room.</summary>
    public async Task IdleAsync(string? kind = null)
    {
        while (true)
        {
            Dispatch();
            List<Task> running;
            lock (_gate)
                running = _tasks.Where(task => kind is null || _taskMeta[task].Kind == kind).ToList();
            if (running.Count == 0) return;
            await Task.WhenAll(running.Select(async task => { try { await task; } catch { /* attempts report their own failures */ } }));
        }
    }

    /// <summary>Stops starting new effects and waits for running ones; waiting rows remain for the next start.</summary>
    public async Task DrainAsync()
    {
        List<Task> running;
        lock (_gate)
        {
            _stopped = true;
            running = _tasks.ToList();
        }
        await Task.WhenAll(running.Select(async task => { try { await task; } catch { /* ignore */ } }));
    }

    private void Dispatch()
    {
        lock (_gate)
        {
            if (!_started || _stopped) return;
            foreach (var (kind, handler) in _handlers)
            {
                try
                {
                    var runningKeys = new HashSet<string>(_tasks.Where(task => _taskMeta[task].Kind == kind).Select(task => _taskMeta[task].Key));
                    // Ordered kinds block behind their oldest row even when it is not yet due; limit() is queried only after ready rows exist.
                    var rows = handler.Ordered
                        ? QueryRows("SELECT key, value, seq, generation, attempts, due FROM effect WHERE kind = @kind ORDER BY seq LIMIT 1", ("@kind", kind))
                        : QueryRows("SELECT key, value, seq, generation, attempts, due FROM effect WHERE kind = @kind AND due <= @due ORDER BY seq LIMIT @limit",
                            ("@kind", kind), ("@due", _now()), ("@limit", 16 + runningKeys.Count));
                    var ready = handler.Ordered && runningKeys.Count > 0
                        ? new List<Row>()
                        : rows.Where(row => row.Due <= _now() && !runningKeys.Contains(row.Key)).ToList();
                    var room = ready.Count > 0 ? handler.Limit() - runningKeys.Count : 0;
                    foreach (var row in ready)
                    {
                        if (room-- <= 0) break;
                        RunAttempt(kind, handler, row);
                    }
                    if (_broken.Remove(kind)) Report(kind);
                }
                catch (Exception error)
                {
                    Failed(kind, error);
                }
            }
        }
    }

    private void RunAttempt(string kind, EffectHandler handler, Row row)
    {
        var completion = new TaskCompletionSource<object?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var task = completion.Task;
        _tasks.Add(task);
        _taskMeta[task] = (kind, row.Key);
        _ = Task.Run(async () =>
        {
            try
            {
                await AttemptAsync(kind, handler, row).ConfigureAwait(false);
            }
            catch (Exception error)
            {
                Failed(kind, error);
            }
            finally
            {
                lock (_gate)
                {
                    _tasks.Remove(task);
                    _taskMeta.Remove(task);
                }
                completion.TrySetResult(null);
                Kick();
            }
        });
    }

    private async Task AttemptAsync(string kind, EffectHandler handler, Row row)
    {
        Exception? failure = null;
        try
        {
            await handler.Run(JsonNode.Parse(row.Value)!, row.Key).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            failure = error;
        }
        // Match seq and generation so a row replaced or re-queued while running is not overwritten.
        const string own = "kind = @kind AND key = @key AND seq = @seq AND generation = @generation";
        (string, object?)[] Own() => new[] { ("@kind", (object?)kind), ("@key", row.Key), ("@seq", row.Seq), ("@generation", row.Generation) };

        if (failure is null)
        {
            Exec($"DELETE FROM effect WHERE {own}", Own());
        }
        else if (_stopped)
        {
            // Leave running rows untouched on shutdown so they retry on the next start.
            return;
        }
        else if (failure is Later)
        {
            Exec($"UPDATE effect SET due = @due WHERE {own}",
                new[] { ("@due", (object?)(_now() + handler.RetryInitialMs)) }.Concat(Own()).ToArray());
        }
        else
        {
            var delay = Math.Min(handler.RetryMaxMs, (long)handler.RetryInitialMs * (long)Math.Pow(2, Math.Min(row.Attempts, 16)));
            var message = failure.ToString();
            if (message.Length > 1000) message = message[..1000];
            Exec($"UPDATE effect SET attempts = attempts + 1, error = @error, due = @due WHERE {own}",
                new[] { ("@error", (object?)message), ("@due", (object?)(_now() + delay)) }.Concat(Own()).ToArray());
        }
        if (!_stopped) Report(kind);
    }

    private void Failed(string kind, Exception error)
    {
        lock (_gate)
        {
            _broken.Add(kind);
            if (_health.TryGetValue(kind, out var entry))
                entry.Set(new Health
                {
                    State = "error",
                    Detail = $"The effect queue failed: {error}",
                    At = JsDate.ToIso(_now()),
                });
        }
    }

    private void Report(string kind)
    {
        lock (_gate)
        {
            long waiting;
            string? since;
            long attempts;
            string? error;
            (waiting, since, attempts, error) = _store.WithLock(() =>
            {
                using var command = RawCommand("""
                    SELECT COUNT(*) AS waiting, MIN(since) AS since, MAX(attempts) AS attempts,
                      (SELECT error FROM effect WHERE kind = @kind AND attempts > 0 ORDER BY seq DESC LIMIT 1) AS error
                    FROM effect WHERE kind = @kind
                    """, ("@kind", kind));
                using var reader = command.ExecuteReader();
                long waitingCount = 0;
                string? sinceValue = null;
                long attemptsValue = 0;
                string? errorValue = null;
                if (reader.Read())
                {
                    waitingCount = reader.IsDBNull(0) ? 0 : reader.GetInt64(0);
                    sinceValue = reader.IsDBNull(1) ? null : reader.GetString(1);
                    attemptsValue = reader.IsDBNull(2) ? 0 : reader.GetInt64(2);
                    errorValue = reader.IsDBNull(3) ? null : reader.GetString(3);
                }
                return (waitingCount, sinceValue, attemptsValue, errorValue);
            });
            var failing = attempts >= FailuresBeforeError && !(_handlers.TryGetValue(kind, out var handler) && handler.Quiet);
            var detail = waiting > 0 ? $"{waiting} waiting since {since}" : "Nothing waiting";
            if (!_health.TryGetValue(kind, out var entry)) return;
            entry.Set(failing
                ? new Health
                {
                    State = "error",
                    Detail = $"{detail}; the last failure: {error}",
                    At = JsDate.ToIso(_now()),
                }
                : new Health
                {
                    State = "ready",
                    Detail = detail,
                    At = JsDate.ToIso(_now()),
                });
        }
    }
}
