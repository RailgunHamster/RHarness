using System.Globalization;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Microsoft.Data.Sqlite;

namespace RHarness.Core;

public static class StoreSchema
{
    public const int Version = 11;
    public const int Oldest = 10;

    public static string TooOld(int version) =>
        $"Orchestrator database schema {version} predates schema {Oldest}, which this version cannot migrate; start with a new state directory";
}

/// <summary>JSON options for state stored in SQLite: camelCase names, null omission and JavaScript-compatible escaping.</summary>
public static class StoreJson
{
    public static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    public static string Serialize<T>(T value) => JsonSerializer.Serialize(value, Options);
    public static T? Deserialize<T>(string text) => JsonSerializer.Deserialize<T>(text, Options);
}

public sealed class ReceiptDrop
{
    public string At { get; set; } = "";
    /// <summary>channelGone | channelIgnored</summary>
    public string Reason { get; set; } = "";
}

/// <summary>Outbox message receipt tracked from the moment it is queued (pending, sent, dropped).</summary>
public class OutboxReceipt : OutboundMessage
{
    public ReplyStatus Status { get; set; } = ReplyStatus.Pending;
    public ReceiptDrop? Dropped { get; set; }
}

public sealed class FailingReply : OutboxReceipt
{
    public int Attempts { get; set; }
    public string Error { get; set; } = "";
}

/// <summary>Saved settings snapshot with the policy version and ticket notifications it produced.</summary>
public sealed class SettingsVersion : IVersionedRecord
{
    public int Revision { get; set; }
    public string SavedAt { get; set; } = "";
    /// <summary>panel | tool | sync | internal</summary>
    public string Source { get; set; } = "internal";
    public string? Block { get; set; }
    public string PolicyVersion { get; set; } = "";
    public bool PolicyChanged { get; set; }
    public List<string> Notified { get; set; } = new();
    public Settings Settings { get; set; } = new();
}

/// <summary>Fields of a settings save besides revision, timestamp and the parsed settings.</summary>
public sealed class SettingsRecordMeta
{
    public string Source { get; set; } = "internal";
    public string? Block { get; set; }
    public string PolicyVersion { get; set; } = "";
    public bool PolicyChanged { get; set; }
    public List<string> Notified { get; set; } = new();
}

/// <summary>
/// SQLite backing store implementing domain Repositories, versioned settings, outbox receipts and key-value state.
/// The Engine mutates aggregates inside atomic savepoint transactions while Sources, views and the Outbox read state or
/// update their own records. Schema 10 to 11 migration is injected until its TypeScript module is ported.
/// </summary>
public sealed class Store : IRepositories, IKvStore, IDisposable
{
    private static readonly Dictionary<string, Dictionary<string, string>> GeneratedSets = new()
    {
        ["ticket"] = new()
        {
            ["open"] = "INTEGER AS (CASE WHEN value -> '$.ended' IS NULL THEN 1 END)",
            ["active"] = """
                INTEGER AS (CASE WHEN json_array_length(value, '$.undelivered') > 0
                  OR value ->> '$.assignments[#-1].state' IN ('pending', 'running') THEN 1 END)
                """,
        },
        ["thread"] = new()
        {
            ["active"] = "INTEGER AS (CASE WHEN json_array_length(value, '$.pending') > 0 OR value -> '$.evaluating' IS NOT NULL THEN 1 END)",
            ["subscribed"] = "TEXT AS (CASE WHEN json_array_length(value, '$.subscriptions') > 0 THEN value ->> '$.ref.source' END)",
        },
        ["outbox"] = new()
        {
            ["dropped"] = "TEXT AS (value ->> '$.dropped.at')",
            ["pending"] = """
                TEXT AS (CASE WHEN value ->> '$.status' = 'pending'
                  AND value ->> '$.ticketId' IS NOT NULL THEN (value ->> '$.ticketId') || ' ' || (value ->> '$.channel.thread') END)
                """,
        },
    };

    private const string SchemaDdl = """
        CREATE TABLE IF NOT EXISTS trigger (id TEXT PRIMARY KEY, value TEXT NOT NULL, at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS disposition (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS thread (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS decision (id TEXT PRIMARY KEY, thread TEXT NOT NULL, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS trigger_thread (thread TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, human INTEGER NOT NULL,
          PRIMARY KEY (thread, id));
        CREATE TABLE IF NOT EXISTS effect (kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, seq INTEGER NOT NULL,
          generation INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', due INTEGER NOT NULL,
          since TEXT NOT NULL, PRIMARY KEY (kind, key));
        CREATE INDEX IF NOT EXISTS trigger_at ON trigger(at);
        CREATE INDEX IF NOT EXISTS trigger_thread_at ON trigger_thread(thread, at);
        CREATE INDEX IF NOT EXISTS decision_thread ON decision(thread);
        CREATE INDEX IF NOT EXISTS effect_due ON effect(kind, due, seq);
        """;

    private readonly SqliteConnection _db;
    private readonly Action<Exception> _report;
    private readonly Versions<SettingsVersion> _settingsVersions;
    private int _depth;
    private readonly List<List<Action>> _committed = new();
    /// <summary>Serializes access to the single SQLite connection across engine, effects and settings threads.</summary>
    private readonly object _dbGate = new();

    /// <summary>Current savepoint nesting depth (0 outside any transaction).</summary>
    public int Depth => _depth;

    /// <summary>Runs work while holding the store's connection lock (reentrant).</summary>
    public T WithLock<T>(Func<T> work)
    {
        lock (_dbGate) return work();
    }

    public Store(string path, Action<Exception>? report = null, Action<Store>? migrateTo11 = null)
    {
        _report = report ?? (_ => { });
        var directory = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
        _db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Pooling = false,
            DefaultTimeout = 5,
        }.ToString());
        _db.Open();
        Triggers = new TriggerRepository(this);
        Threads = new ThreadRepository(this);
        Tickets = new TicketRepository(this);
        Decisions = new DecisionRepository(this);
        Read = new StoreReads(_db, _dbGate);
        _settingsVersions = new Versions<SettingsVersion>(this, Kv.Settings.Revision, "settings-version:",
            revision => Kv.Settings.Version(revision));
        try
        {
            if (!OperatingSystem.IsWindows())
                File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            Exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
            int? version = TryGet<int>(Kv.Store.Schema, out var storedVersion) ? storedVersion : null;
            if (version is not null && version > StoreSchema.Version)
                throw new InvalidOperationException($"Unsupported orchestrator database version {version}");
            if (version is not null && version < StoreSchema.Oldest)
                throw new InvalidOperationException(StoreSchema.TooOld(version.Value));
            var migrating = version is not null && version < StoreSchema.Version;
            try
            {
                Atomic(() =>
                {
                    Exec(SchemaDdl);
                    AddColumns();
                    if (migrating)
                    {
                        if (migrateTo11 is null)
                            throw new NotSupportedException(
                                $"Migrating orchestrator database schema {version} to schema {StoreSchema.Version} is not implemented in this build");
                        migrateTo11(this);
                    }
                    if (version != StoreSchema.Version) Set(Kv.Store.Schema, StoreSchema.Version);
                });
            }
            catch (Exception error) when (migrating)
            {
                throw new InvalidOperationException(
                    $"The orchestrator database is unchanged at schema {version}: its migration to schema {StoreSchema.Version} failed: {error.Message}",
                    error);
            }
        }
        catch
        {
            _db.Close();
            _db.Dispose();
            throw;
        }
    }

    public SqliteConnection Db => _db;
    public StoreReads Read { get; }
    private bool _closed;

    public void Close()
    {
        lock (_dbGate)
        {
            if (_closed) return;
            _closed = true;
            _db.Close();
            _db.Dispose();
        }
    }

    public void Dispose() => Close();

    private void AddColumns()
    {
        HashSet<string> Columns(string table)
        {
            var names = new HashSet<string>(StringComparer.Ordinal);
            using var command = Command("SELECT name FROM pragma_table_xinfo(@table)", ("@table", table));
            using var reader = command.ExecuteReader();
            while (reader.Read()) names.Add(reader.GetString(0));
            return names;
        }
        foreach (var (table, definitions) in GeneratedSets)
        {
            string sql;
            using (var sqlCommand = Command("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = @table", ("@table", table)))
                sql = sqlCommand.ExecuteScalar() as string ?? "";
            var generated = new List<string>();
            using (var generatedCommand = Command("SELECT name FROM pragma_table_xinfo(@table) WHERE hidden IN (2, 3)", ("@table", table)))
            using (var reader = generatedCommand.ExecuteReader())
                while (reader.Read()) generated.Add(reader.GetString(0));
            foreach (var name in generated)
            {
                if (definitions.TryGetValue(name, out var definition) && sql.Contains($"{name} {definition}")) continue;
                Exec($"DROP INDEX IF EXISTS {table}_{name}; ALTER TABLE {table} DROP COLUMN {name}");
            }
            var existing = Columns(table);
            foreach (var (name, definition) in definitions)
            {
                if (!existing.Contains(name)) Exec($"ALTER TABLE {table} ADD COLUMN {name} {definition}");
                Exec($"CREATE INDEX IF NOT EXISTS {table}_{name} ON {table}({name}) WHERE {name} IS NOT NULL");
            }
        }
        if (!Columns("effect").Contains("generation"))
            Exec("ALTER TABLE effect ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
    }

    // Transactions

    public T Atomic<T>(Func<T> operation)
    {
        T value;
        List<Action>? callbacks = null;
        lock (_dbGate)
        {
            var level = _depth++;
            var name = $"orchestrator_atomic_{level}";
            if (_committed.Count <= level) _committed.Add(new List<Action>());
            _committed[level] = new List<Action>();
            Exec($"SAVEPOINT {name}");
            try
            {
                value = operation();
                Exec($"RELEASE {name}");
            }
            catch
            {
                try
                {
                    Exec($"ROLLBACK TO {name}");
                    Exec($"RELEASE {name}");
                }
                catch
                {
                    // Rolling back failed too; the original error is more useful.
                }
                _committed[level] = new List<Action>();
                throw;
            }
            finally
            {
                _depth--;
            }
            var actions = _committed[level];
            _committed[level] = new List<Action>();
            if (level > 0) _committed[level - 1].AddRange(actions);
            else callbacks = actions;
        }
        // Post-commit callbacks run outside the connection lock so they may enqueue or dispatch effects safely.
        if (callbacks is not null)
        {
            foreach (var action in callbacks)
            {
                try { action(); }
                catch (Exception error) { _report(error); }
            }
        }
        return value;
    }

    public void Atomic(Action operation)
        => Atomic<object?>(() =>
        {
            operation();
            return null;
        });

    public void AfterCommit(Action action)
    {
        if (_depth > 0) _committed[_depth - 1].Add(action);
        else action();
    }

    private SqliteCommand Command(string sql, params (string Name, object? Value)[] parameters)
    {
        var command = _db.CreateCommand();
        command.CommandText = sql;
        foreach (var (name, value) in parameters) command.Parameters.AddWithValue(name, value ?? DBNull.Value);
        return command;
    }

    private void Exec(string sql)
    {
        lock (_dbGate)
        {
            using var command = _db.CreateCommand();
            command.CommandText = sql;
            command.ExecuteNonQuery();
        }
    }

    private int Exec(string sql, params (string Name, object? Value)[] parameters)
    {
        lock (_dbGate)
        {
            using var command = Command(sql, parameters);
            return command.ExecuteNonQuery();
        }
    }

    private List<T> Values<T>(string sql, params (string Name, object? Value)[] parameters)
    {
        lock (_dbGate)
        {
            using var command = Command(sql, parameters);
            using var reader = command.ExecuteReader();
            var values = new List<T>();
            while (reader.Read())
                values.Add(StoreJson.Deserialize<T>(reader.GetString(0))!);
            return values;
        }
    }

    private T? Value<T>(string sql, params (string Name, object? Value)[] parameters) where T : class
    {
        lock (_dbGate)
        {
            using var command = Command(sql, parameters);
            var result = command.ExecuteScalar();
            return result is null or DBNull ? null : StoreJson.Deserialize<T>((string)result);
        }
    }

    // KV store

    public bool TryGet<T>(string key, out T value)
    {
        lock (_dbGate)
        {
            using var command = Command("SELECT value FROM kv WHERE key = @key", ("@key", key));
            var result = command.ExecuteScalar();
            if (result is null or DBNull)
            {
                value = default!;
                return false;
            }
            value = StoreJson.Deserialize<T>((string)result)!;
            return true;
        }
    }

    public void Set<T>(string key, T value)
        => Exec("INSERT INTO kv VALUES (@key, @value) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            ("@key", key), ("@value", StoreJson.Serialize(value)));

    public void DeleteKey(string key) => Exec("DELETE FROM kv WHERE key = @key", ("@key", key));

    public IReadOnlyList<string> Keys(string prefix)
    {
        lock (_dbGate)
        {
            var escaped = prefix.Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");
            using var command = Command("SELECT key FROM kv WHERE key LIKE @pattern ESCAPE '\\'", ("@pattern", escaped + "%"));
            using var reader = command.ExecuteReader();
            var keys = new List<string>();
            while (reader.Read()) keys.Add(reader.GetString(0));
            return keys;
        }
    }

    // Repositories

    public ITriggerRepository Triggers { get; }
    public IThreadRepository Threads { get; }
    public ITicketRepository Tickets { get; }
    public IDecisionRepository Decisions { get; }

    private void IndexThreads(Trigger trigger)
    {
        Exec("DELETE FROM trigger_thread WHERE id = @id", ("@id", trigger.Id));
        foreach (var reference in trigger.Threads)
            Exec("INSERT OR IGNORE INTO trigger_thread (thread, id, at, human) VALUES (@thread, @id, @at, @human)",
                ("@thread", Model.ThreadKey(reference)), ("@id", trigger.Id), ("@at", trigger.At),
                ("@human", trigger.Human ? 1 : 0));
    }

    private sealed class TriggerRepository(Store store) : ITriggerRepository
    {
        public Trigger? Get(string id)
            => store.Value<Trigger>("SELECT value FROM trigger WHERE id = @id", ("@id", id));

        public void Save(Trigger trigger) => store.Atomic(() =>
        {
            store.Exec("INSERT INTO trigger VALUES (@id, @value, @at) ON CONFLICT(id) DO UPDATE SET value = excluded.value, at = excluded.at",
                ("@id", trigger.Id), ("@value", StoreJson.Serialize(trigger)), ("@at", trigger.At));
            store.IndexThreads(trigger);
        });

        public TriggerDisposition? Disposition(string id)
            => store.Value<TriggerDisposition>("SELECT value FROM disposition WHERE id = @id", ("@id", id));

        public void SaveDisposition(string id, TriggerDisposition value)
            => store.Exec("INSERT INTO disposition VALUES (@id, @value) ON CONFLICT(id) DO UPDATE SET value = excluded.value",
                ("@id", id), ("@value", StoreJson.Serialize(value)));
    }

    private sealed class ThreadRepository(Store store) : IThreadRepository
    {
        public Thread? Get(string key)
            => store.Value<Thread>("SELECT value FROM thread WHERE key = @key", ("@key", key));

        public void Save(Thread thread)
            => store.Exec("INSERT INTO thread VALUES (@key, @value) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                ("@key", thread.Key), ("@value", StoreJson.Serialize(thread)));

        public IReadOnlyList<Thread> List() => store.Values<Thread>("SELECT value FROM thread ORDER BY rowid");

        public IReadOnlyList<Thread> Active()
            => store.Values<Thread>("SELECT value FROM thread WHERE active = 1 ORDER BY rowid");
    }

    private sealed class TicketRepository(Store store) : ITicketRepository
    {
        public Ticket? Get(string id)
            => store.Value<Ticket>("SELECT value FROM ticket WHERE id = @id", ("@id", id));

        public void Save(Ticket ticket)
            => store.Exec("INSERT INTO ticket VALUES (@id, @value) ON CONFLICT(id) DO UPDATE SET value = excluded.value",
                ("@id", ticket.Id), ("@value", StoreJson.Serialize(ticket)));

        /// <summary>Newest first.</summary>
        public IReadOnlyList<Ticket> List() => store.Values<Ticket>("SELECT value FROM ticket ORDER BY rowid DESC");

        /// <summary>Newest first.</summary>
        public IReadOnlyList<Ticket> Open() => store.Values<Ticket>("SELECT value FROM ticket WHERE open = 1 ORDER BY rowid DESC");

        /// <summary>Newest first.</summary>
        public IReadOnlyList<Ticket> Active() => store.Values<Ticket>("SELECT value FROM ticket WHERE active = 1 ORDER BY rowid DESC");
    }

    private sealed class DecisionRepository(Store store) : IDecisionRepository
    {
        public Decision? Get(string id)
            => store.Value<Decision>("SELECT value FROM decision WHERE id = @id", ("@id", id));

        public void Save(Decision decision)
            => store.Exec("INSERT INTO decision VALUES (@id, @thread, @value) ON CONFLICT(id) DO UPDATE SET value = excluded.value, thread = excluded.thread",
                ("@id", decision.Id), ("@thread", decision.ThreadKey), ("@value", StoreJson.Serialize(decision)));

        public IReadOnlyList<Decision> ByThread(string key)
            => store.Values<Decision>("SELECT value FROM decision WHERE thread = @thread ORDER BY rowid", ("@thread", key));
    }

    // Thread metadata

    /// <summary>Atomically sets or removes (null) source-specific metadata keys on a thread after re-reading it.</summary>
    public void PatchMeta(string key, JsonObject patch)
    {
        Atomic(() =>
        {
            var thread = Threads.Get(key);
            if (thread is null) return;
            var meta = JsonTools.Clone(thread.Meta);
            foreach (var pair in patch)
            {
                if (pair.Value is null) meta.Remove(pair.Key);
                else meta[pair.Key] = pair.Value.DeepClone();
            }
            if (!JsonNode.DeepEquals(meta, thread.Meta))
            {
                thread.Meta = meta;
                Threads.Save(thread);
            }
        });
    }

    /// <summary>
    /// Updates human-facing thread metadata (label, url, facts, where a null fact removes it by ID); no-op if the thread
    /// does not exist. Always records a facts object, like the TypeScript store.
    /// </summary>
    public void DescribeThread(string key, ThreadDescription patch)
    {
        var thread = Threads.Get(key);
        if (thread is null) return;
        var meta = JsonTools.Clone(thread.Meta);
        var facts = meta["facts"] is JsonObject existing ? (JsonObject)existing.DeepClone() : new JsonObject();
        foreach (var (id, fact) in patch.Facts ?? new Dictionary<string, JsonNode?>())
        {
            if (fact is not null) facts[id] = fact.DeepClone();
            else facts.Remove(id);
        }
        if (patch.Label is not null) meta["label"] = patch.Label;
        if (patch.Url is not null) meta["url"] = patch.Url;
        meta["facts"] = facts;
        if (StoreJson.Serialize(meta) == StoreJson.Serialize(thread.Meta)) return;
        thread.Meta = meta;
        Threads.Save(thread);
    }

    // Settings

    public Settings Settings()
    {
        var current = _settingsVersions.Current();
        var json = current is null ? "{}" : StoreJson.Serialize(current.Settings);
        return SettingsJson.Parse(json);
    }

    /// <summary>Revision of one settings block; each page saves against its own block for optimistic concurrency.</summary>
    public int BlockRevision(string block) => TryGet<int>(Kv.Settings.Block(block), out var revision) ? revision : 0;

    public Settings SaveSettings(JsonNode value, SettingsRecordMeta? record = null)
    {
        var settings = SettingsJson.Parse(value);
        record ??= new SettingsRecordMeta();
        return Atomic(() =>
        {
            _settingsVersions.Save(revision => new SettingsVersion
            {
                Revision = revision,
                SavedAt = JsDate.NowIso(),
                Source = record.Source,
                Block = record.Block,
                PolicyVersion = record.PolicyVersion,
                PolicyChanged = record.PolicyChanged,
                Notified = new List<string>(record.Notified),
                Settings = settings,
            });
            if (!string.IsNullOrEmpty(record.Block))
                Set(Kv.Settings.Block(record.Block!), BlockRevision(record.Block!) + 1);
            return settings;
        });
    }

    /// <summary>Saved settings revisions, newest first.</summary>
    public IReadOnlyList<SettingsVersion> SettingsHistory(int limit = 20) => _settingsVersions.List(limit);

    // Outbox receipts

    public ReplyStatus? ReplyStatusOf(string id) => GetReceipt(id)?.Status;

    public OutboxReceipt? GetReceipt(string id) => Value<OutboxReceipt>("SELECT value FROM outbox WHERE id = @id", ("@id", id));

    /// <summary>Pending message receipts, oldest first.</summary>
    public IReadOnlyList<OutboxReceipt> WaitingReceipts()
        => Values<OutboxReceipt>("SELECT value FROM outbox WHERE value ->> '$.status' = 'pending' ORDER BY rowid");

    /// <summary>True if an earlier message for the same ticket and conversation is still pending with fewer than failures attempts.</summary>
    public bool ReceiptBehind(string id, int failures)
    {
        lock (_dbGate)
        {
            using var command = Command("""
                SELECT 1 FROM outbox earlier
                JOIN outbox message ON message.id = @id LEFT JOIN effect ON effect.kind = 'reply' AND effect.key = earlier.id
                WHERE earlier.pending = message.pending AND earlier.rowid < message.rowid AND IFNULL(effect.attempts, 0) < @failures LIMIT 1
                """, ("@id", id), ("@failures", failures));
            return command.ExecuteScalar() is not (null or DBNull);
        }
    }

    /// <summary>Records a new pending message receipt; an already-recorded message ID keeps its original receipt.</summary>
    public bool AddReceipt(OutboundMessage message)
    {
        var receipt = new OutboxReceipt
        {
            Id = message.Id,
            Channel = message.Channel,
            Text = message.Text,
            Kind = message.Kind,
            TicketId = message.TicketId,
            Status = ReplyStatus.Pending,
        };
        return Exec("INSERT OR IGNORE INTO outbox (id, value) VALUES (@id, @value)",
            ("@id", message.Id), ("@value", StoreJson.Serialize(receipt))) > 0;
    }

    /// <summary>Marks a pending receipt as sent or dropped; recreates the receipt if it was withdrawn while being sent.</summary>
    public void SettleReceipt(OutboundMessage message, string outcome)
    {
        var at = JsDate.NowIso();
        var patchJson = outcome == "sent"
            ? StoreJson.Serialize(new { status = "sent" })
            : StoreJson.Serialize(new { status = "dropped", dropped = new { at, reason = outcome } });
        var changed = Exec(
            "UPDATE outbox SET value = json_patch(value, @patch) WHERE id = @id AND value ->> '$.status' = 'pending'",
            ("@patch", patchJson), ("@id", message.Id));
        if (changed > 0) return;
        var receipt = new OutboxReceipt
        {
            Id = message.Id,
            Channel = message.Channel,
            Text = message.Text,
            Kind = message.Kind,
            TicketId = message.TicketId,
            Status = outcome == "sent" ? ReplyStatus.Sent : ReplyStatus.Dropped,
            Dropped = outcome == "sent" ? null : new ReceiptDrop { At = at, Reason = outcome },
        };
        Exec("INSERT OR IGNORE INTO outbox (id, value) VALUES (@id, @value)",
            ("@id", message.Id), ("@value", StoreJson.Serialize(receipt)));
    }

    /// <summary>Withdraws a pending message that has not yet been sent.</summary>
    public bool WithdrawReceipt(string id)
        => Exec("DELETE FROM outbox WHERE id = @id AND value ->> '$.status' = 'pending'", ("@id", id)) > 0;

    public string FormatNumber(int value) => value.ToString(CultureInfo.InvariantCulture);
}
