using System.Text.RegularExpressions;

namespace RHarness.Core;

/// <summary>Admits a turn to a serving endpoint's pool and releases its slot while a tool runs inside the turn.</summary>
public interface IDuringTool
{
    /// <summary>Releases the turn's slot while <paramref name="work"/> runs and re-acquires it afterwards.</summary>
    Task<R> Run<R>(Func<Task<R>> work);
}

/// <summary>
/// Per-serving-endpoint admission for model turns, with FIFO aging, shared rate-limit cooldown and cancellable waiting.
/// Waiting 30 seconds gives a background turn the priority of a new interactive one.
/// </summary>
public sealed class ModelQueue
{
    private sealed class Waiting
    {
        public long Since;
        public int Priority;
        public Action Start = () => { };
    }

    private sealed class Pool
    {
        public int Running;
        public List<Waiting> Waiting = new();
        public long Cooldown;
        public CancellationTokenSource? Wake;
    }

    private sealed class Admission : IDuringTool
    {
        private readonly ModelQueue _queue;
        private readonly Pool _pool;
        private readonly bool _foreground;
        private readonly CancellationToken _signal;
        private bool _held;
        private bool _closed;
        private Task? _pending;

        public Admission(ModelQueue queue, Pool pool, bool foreground, CancellationToken signal)
        {
            _queue = queue;
            _pool = pool;
            _foreground = foreground;
            _signal = signal;
        }

        public void Close() => _closed = true;

        public void Release()
        {
            if (!_held) return;
            _held = false;
            lock (_pool) _pool.Running--;
            _queue.Drain(_pool);
        }

        public Task Acquire()
        {
            _signal.ThrowIfCancellationRequested();
            if (_held || _closed) return Task.CompletedTask;
            return _pending ??= Wait();
        }

        private Task Wait()
        {
            var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            Waiting? waiter = null;
            void Cancel()
            {
                lock (_pool)
                {
                    if (waiter is not null) _pool.Waiting.Remove(waiter);
                }
                completion.TrySetCanceled(_signal);
                _queue.Drain(_pool);
            }
            CancellationTokenRegistration registration = default;
            waiter = new Waiting
            {
                Since = _queue.Now(),
                Priority = _foreground ? 1 : 0,
                Start = () =>
                {
                    registration.Dispose();
                    if (!_closed)
                    {
                        _held = true;
                        lock (_pool) _pool.Running++;
                    }
                    completion.TrySetResult();
                },
            };
            lock (_pool) _pool.Waiting.Add(waiter);
            registration = _signal.Register(Cancel);
            _queue.Drain(_pool);
            return completion.Task.ContinueWith(_ =>
            {
                _pending = null;
            }, TaskScheduler.Default);
        }

        public async Task<R> Run<R>(Func<Task<R>> work)
        {
            Release();
            try
            {
                return await work().ConfigureAwait(false);
            }
            finally
            {
                if (!_closed) await Acquire().ConfigureAwait(false);
            }
        }
    }

    private static readonly Regex RateLimited = new(@"\b429\b|rate.?limit|too many requests", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex RetryAfter = new(@"retry.after\D{0,6}(\d+)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private readonly int _capacity;
    private readonly Dictionary<string, Pool> _pools = new();
    private readonly Func<long> _now;

    public ModelQueue(int capacity = 2, Func<long>? now = null)
    {
        if (capacity < 1) throw new ArgumentException("Capacity must be a positive integer");
        _capacity = capacity;
        _now = now ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    }

    private long Now() => _now();

    public List<ModelQueueSnapshot> Snapshot()
        => _pools.Values.Select(pool => new ModelQueueSnapshot
        {
            Running = pool.Running,
            Queued = pool.Waiting.Count,
            CooldownMs = Math.Max(0, pool.Cooldown - Now()),
        }).ToList();

    public async Task<T> Run<T>(string endpoint, bool foreground, CancellationToken signal, Func<IDuringTool, Task<T>> task)
    {
        signal.ThrowIfCancellationRequested();
        if (!_pools.TryGetValue(endpoint, out var pool))
        {
            pool = new Pool();
            _pools[endpoint] = pool;
        }
        var admission = new Admission(this, pool, foreground, signal);
        await admission.Acquire().ConfigureAwait(false);
        try
        {
            signal.ThrowIfCancellationRequested();
            return await task(admission).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            var message = error.Message;
            if (RateLimited.IsMatch(message))
            {
                var match = RetryAfter.Match(message);
                var seconds = match.Success && double.TryParse(match.Groups[1].Value, System.Globalization.NumberStyles.Float,
                    System.Globalization.CultureInfo.InvariantCulture, out var parsed) ? parsed : 5;
                var clamped = Math.Min(300, Math.Max(1, seconds));
                pool.Cooldown = Math.Max(pool.Cooldown, Now() + (long)(clamped * 1000));
            }
            throw;
        }
        finally
        {
            admission.Close();
            admission.Release();
        }
    }

    private void Drain(Pool pool)
    {
        lock (pool)
        {
            if (pool.Waiting.Count == 0 || pool.Running >= _capacity) return;
            if (pool.Cooldown > Now())
            {
                if (pool.Wake is null)
                {
                    var wake = new CancellationTokenSource();
                    pool.Wake = wake;
                    var delay = (int)Math.Min(int.MaxValue, pool.Cooldown - Now());
                    _ = Task.Run(async () =>
                    {
                        try { await Task.Delay(delay, wake.Token).ConfigureAwait(false); }
                        catch (OperationCanceledException) { return; }
                        lock (pool)
                        {
                            if (pool.Wake == wake) pool.Wake = null;
                        }
                        Drain(pool);
                    });
                }
                return;
            }
            // Waiting 30 seconds gives a background turn the priority of a new interactive one.
            pool.Waiting.Sort((a, b) =>
            {
                var delta = ((long)(b.Priority - a.Priority) * 30_000 + a.Since - b.Since);
                return delta < 0 ? -1 : delta > 0 ? 1 : 0;
            });
            while (pool.Running < _capacity && pool.Waiting.Count > 0)
            {
                var waiter = pool.Waiting[0];
                pool.Waiting.RemoveAt(0);
                waiter.Start();
            }
        }
    }
}

public sealed class ModelQueueSnapshot
{
    public int Running { get; set; }
    public int Queued { get; set; }
    public long CooldownMs { get; set; }
}
