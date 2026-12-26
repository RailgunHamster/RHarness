using Microsoft.Data.Sqlite;

namespace RHarness.Core;

public sealed class TriggerStat
{
    public int Received { get; set; }
    public int Filtered { get; set; }
    public string LastAt { get; set; } = "";
}

public sealed class FlowCounts
{
    public int Judged { get; set; }
    public int Accepted { get; set; }
}

public sealed class TriggerQuery
{
    public string? Source { get; set; }
    public bool Filtered { get; set; }
}

public sealed class TriggerPage
{
    public List<Trigger> Items { get; set; } = new();
    public bool More { get; set; }
}

public sealed class TimelinePlace
{
    public string At { get; set; } = "";
    public string Id { get; set; } = "";
}

public sealed class Neighbours
{
    public Trigger? Before { get; set; }
    public Trigger? After { get; set; }
}

public sealed class DecisionQuery
{
    public List<string> Kinds { get; set; } = new();
    public string Since { get; set; } = "";
}

public sealed class DecisionPage
{
    public List<Decision> Items { get; set; } = new();
    public bool More { get; set; }
}

/// <summary>Read-only Store queries for management views, tools and Source polling (ported from store-read.ts).</summary>
public sealed class StoreReads
{
    private readonly SqliteConnection _db;
    private readonly object _gate;

    public StoreReads(SqliteConnection db, object? gate = null)
    {
        _db = db;
        _gate = gate ?? new object();
    }

    private List<T> Values<T>(string sql, params (string Name, object? Value)[] parameters)
    {
        lock (_gate)
        {
            using var command = _db.CreateCommand();
            command.CommandText = sql;
            foreach (var (name, value) in parameters) command.Parameters.AddWithValue(name, value ?? DBNull.Value);
            using var reader = command.ExecuteReader();
            var values = new List<T>();
            while (reader.Read()) values.Add(StoreJson.Deserialize<T>(reader.GetString(0))!);
            return values;
        }
    }

    private T? Value<T>(string sql, params (string Name, object? Value)[] parameters) where T : class
    {
        var values = Values<T>(sql, parameters);
        return values.Count > 0 ? values[0] : null;
    }

    private object? Scalar(string sql, params (string Name, object? Value)[] parameters)
    {
        lock (_gate)
        {
            using var command = _db.CreateCommand();
            command.CommandText = sql;
            foreach (var (name, value) in parameters) command.Parameters.AddWithValue(name, value ?? DBNull.Value);
            return command.ExecuteScalar();
        }
    }

    /// <summary>Newest first by arrival (rowid) order rather than trigger timestamp.</summary>
    public List<Trigger> RecentTriggers(int offset = 0, int limit = 50)
        => Values<Trigger>("SELECT value FROM trigger ORDER BY rowid DESC LIMIT @limit OFFSET @offset",
            ("@limit", limit), ("@offset", offset));

    /// <summary>Per-source trigger counts since since, plus the latest arrival timestamp across all time.</summary>
    public Dictionary<string, TriggerStat> TriggerStats(string since)
    {
        lock (_gate)
        {
            var result = new Dictionary<string, TriggerStat>();
            using var command = _db.CreateCommand();
            command.CommandText = """
                SELECT json_extract(t.value, '$.source') AS source, MAX(t.at) AS last, SUM(t.at >= @since) AS received,
                       SUM(t.at >= @since AND json_extract(d.value, '$.filtered') IS NOT NULL) AS filtered
                FROM trigger t LEFT JOIN disposition d ON d.id = t.id GROUP BY source
                """;
            command.Parameters.AddWithValue("@since", since);
            using var reader = command.ExecuteReader();
            while (reader.Read())
            {
                var source = reader.IsDBNull(0) ? "" : reader.GetString(0);
                result[source] = new TriggerStat
                {
                    Received = reader.IsDBNull(2) ? 0 : Convert.ToInt32(reader.GetValue(2)),
                    Filtered = reader.IsDBNull(3) ? 0 : Convert.ToInt32(reader.GetValue(3)),
                    LastAt = reader.IsDBNull(1) ? "" : reader.GetString(1),
                };
            }
            return result;
        }
    }

    /// <summary>Counts triggers arriving at or after since that passed source filtering and reached a decision.</summary>
    public FlowCounts Flow(string since)
    {
        const string passed = "t.at >= @since AND NOT EXISTS (SELECT 1 FROM disposition s WHERE s.id = t.id AND json_extract(s.value, '$.filtered') IS NOT NULL)";
        var judged = Scalar($"""
            SELECT COUNT(DISTINCT t.id) AS n FROM decision d, json_each(json_extract(d.value, '$.triggerIds')) j
            JOIN trigger t ON t.id = j.value WHERE {passed}
            """, ("@since", since));
        var accepted = Scalar("""
            SELECT COUNT(DISTINCT d.id) AS n FROM decision d, json_each(json_extract(d.value, '$.triggerIds')) j
            JOIN trigger t ON t.id = j.value WHERE json_extract(d.value, '$.kind') IN ('accept', 'reopen') AND t.at >= @since
            """, ("@since", since));
        return new FlowCounts { Judged = Convert.ToInt32(judged ?? 0), Accepted = Convert.ToInt32(accepted ?? 0) };
    }

    public TriggerPage Triggers(TriggerQuery options, int offset = 0, int limit = 50)
    {
        var where = new List<string>();
        var parameters = new List<(string Name, object? Value)>();
        if (!string.IsNullOrEmpty(options.Source))
        {
            where.Add("json_extract(t.value, '$.source') = @source");
            parameters.Add(("@source", options.Source));
        }
        if (options.Filtered) where.Add("json_extract(d.value, '$.filtered') IS NOT NULL");
        parameters.Add(("@limit", limit + 1));
        parameters.Add(("@offset", offset));
        var sql = "SELECT t.value FROM trigger t LEFT JOIN disposition d ON d.id = t.id "
            + (where.Count > 0 ? "WHERE " + string.Join(" AND ", where) + " " : "")
            + "ORDER BY t.at DESC LIMIT @limit OFFSET @offset";
        var rows = Values<Trigger>(sql, parameters.ToArray());
        return new TriggerPage { Items = rows.Take(limit).ToList(), More = rows.Count > limit };
    }

    /// <summary>Latest limit triggers on a thread returned oldest-first, optionally bounded before (or through) before.</summary>
    public List<Trigger> ThreadTriggers(string threadKeyValue, int limit = 50, TimelinePlace? before = null, bool through = false)
    {
        var place = before is null ? "" : $"AND (x.at, x.id) {(through ? "<=" : "<")} (@beforeAt, @beforeId)";
        var parameters = new List<(string Name, object? Value)> { ("@thread", threadKeyValue) };
        if (before is not null)
        {
            parameters.Add(("@beforeAt", before.At));
            parameters.Add(("@beforeId", before.Id));
        }
        parameters.Add(("@limit", limit));
        var rows = Values<Trigger>($"""
            SELECT t.value FROM trigger_thread x JOIN trigger t ON t.id = x.id WHERE x.thread = @thread {place}
            ORDER BY x.at DESC, x.id DESC LIMIT @limit
            """, parameters.ToArray());
        rows.Reverse();
        return rows;
    }

    public List<Trigger> ThreadPage(string threadKeyValue, int offset, int limit)
        => Values<Trigger>("""
            SELECT t.value FROM trigger_thread x JOIN trigger t ON t.id = x.id WHERE x.thread = @thread
            ORDER BY x.at DESC, t.rowid DESC LIMIT @limit OFFSET @offset
            """, ("@thread", threadKeyValue), ("@limit", limit), ("@offset", offset));

    /// <summary>Nearest non-CI triggers on a thread immediately before and after (at, id).</summary>
    public Neighbours NeighboursOf(string threadKeyValue, string at, string id)
    {
        Trigger? Nearest(string side)
        {
            var order = side == "<" ? "DESC" : "ASC";
            return Value<Trigger>($"""
                SELECT t.value FROM trigger_thread x JOIN trigger t ON t.id = x.id
                WHERE x.thread = @thread AND (x.at, x.id) {side} (@at, @id) AND json_extract(t.value, '$.meta.ci') IS NULL
                ORDER BY x.at {order}, x.id {order} LIMIT 1
                """, ("@thread", threadKeyValue), ("@at", at), ("@id", id));
        }
        return new Neighbours { Before = Nearest("<"), After = Nearest(">") };
    }

    /// <summary>Oldest trigger on a thread, used to title the thread in listings.</summary>
    public Trigger? FirstTrigger(string threadKeyValue, bool humanOnly = false)
        => Value<Trigger>(
            $"""
            SELECT t.value FROM trigger_thread x JOIN trigger t ON t.id = x.id WHERE x.thread = @thread
            {(humanOnly ? "AND x.human = 1" : "")} ORDER BY x.at ASC, t.rowid ASC LIMIT 1
            """, ("@thread", threadKeyValue));

    public List<Trigger> Search(string query, int limit = 20)
    {
        var escaped = query.Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");
        var pattern = $"%{escaped}%";
        return Values<Trigger>("""
            SELECT value FROM trigger WHERE id = @query OR json_extract(value, '$.url') LIKE @prefix ESCAPE '\'
            OR json_extract(value, '$.meta.messageId') = @query OR json_extract(value, '$.text') LIKE @pattern ESCAPE '\'
            ORDER BY at DESC LIMIT @limit
            """, ("@query", query), ("@prefix", escaped + "%"), ("@pattern", pattern), ("@limit", limit));
    }

    public List<Decision> RecentDecisions(int offset = 0, int limit = 50)
        => Values<Decision>("SELECT value FROM decision ORDER BY rowid DESC LIMIT @limit OFFSET @offset",
            ("@limit", limit), ("@offset", offset));

    /// <summary>Decisions matching kinds whose triggers arrived at or after since, aligned with Flow window counts.</summary>
    public DecisionPage Decisions(DecisionQuery options, int offset, int limit)
    {
        var where = new List<string>();
        var parameters = new List<(string Name, object? Value)>();
        if (options.Kinds.Count > 0)
        {
            var names = new List<string>();
            for (var index = 0; index < options.Kinds.Count; index++)
            {
                var name = $"@kind{index}";
                names.Add(name);
                parameters.Add((name, options.Kinds[index]));
            }
            where.Add($"json_extract(d.value, '$.kind') IN ({string.Join(", ", names)})");
        }
        if (!string.IsNullOrEmpty(options.Since))
        {
            where.Add("EXISTS (SELECT 1 FROM json_each(json_extract(d.value, '$.triggerIds')) j JOIN trigger t ON t.id = j.value WHERE t.at >= @since)");
            parameters.Add(("@since", options.Since));
        }
        parameters.Add(("@limit", limit + 1));
        parameters.Add(("@offset", offset));
        var sql = "SELECT d.value FROM decision d "
            + (where.Count > 0 ? "WHERE " + string.Join(" AND ", where) + " " : "")
            + "ORDER BY d.rowid DESC LIMIT @limit OFFSET @offset";
        var rows = Values<Decision>(sql, parameters.ToArray());
        return new DecisionPage { Items = rows.Take(limit).ToList(), More = rows.Count > limit };
    }

    /// <summary>Newest decisions of the given kinds.</summary>
    public List<Decision> DecisionsOfKinds(IReadOnlyList<string> kinds, int limit = 30)
    {
        var parameters = new List<(string Name, object? Value)>();
        var names = new List<string>();
        for (var index = 0; index < kinds.Count; index++)
        {
            var name = $"@kind{index}";
            names.Add(name);
            parameters.Add((name, kinds[index]));
        }
        parameters.Add(("@limit", limit));
        var sql = "SELECT value FROM decision WHERE "
            + (names.Count > 0 ? $"json_extract(value, '$.kind') IN ({string.Join(", ", names)})" : "0")
            + " ORDER BY rowid DESC LIMIT @limit";
        return Values<Decision>(sql, parameters.ToArray());
    }

    /// <summary>Messages whose reply effect failed, with consecutive failure count and last error, oldest first.</summary>
    public List<FailingReply> FailingReplies()
    {
        lock (_gate)
        {
            using var command = _db.CreateCommand();
            command.CommandText = """
                SELECT o.value, e.attempts, e.error FROM effect e
                JOIN outbox o ON o.id = e.key WHERE e.kind = 'reply' AND e.attempts > 0 ORDER BY e.seq
                """;
            using var reader = command.ExecuteReader();
            var results = new List<FailingReply>();
            while (reader.Read())
            {
                var receipt = StoreJson.Deserialize<OutboxReceipt>(reader.GetString(0))!;
                results.Add(new FailingReply
                {
                    Id = receipt.Id,
                    Channel = receipt.Channel,
                    Text = receipt.Text,
                    Kind = receipt.Kind,
                    TicketId = receipt.TicketId,
                    Status = receipt.Status,
                    Dropped = receipt.Dropped,
                    Attempts = Convert.ToInt32(reader.GetValue(1)),
                    Error = reader.IsDBNull(2) ? "" : reader.GetString(2),
                });
            }
            return results;
        }
    }

    public List<OutboxReceipt> DroppedReplies(int limit = 20)
        => Values<OutboxReceipt>("SELECT value FROM outbox WHERE dropped IS NOT NULL ORDER BY dropped DESC LIMIT @limit",
            ("@limit", limit));

    public int DroppedSince(string since)
        => Convert.ToInt32(Scalar("SELECT COUNT(*) AS n FROM outbox WHERE dropped >= @since", ("@since", since)) ?? 0);

    public List<Thread> SubscribedThreads(string? source = null)
        => source is not null
            ? Values<Thread>("SELECT value FROM thread WHERE subscribed = @source ORDER BY rowid", ("@source", source))
            // Force the partial index so SQLite does not scan the entire table in rowid order.
            : Values<Thread>("SELECT value FROM thread INDEXED BY thread_subscribed WHERE subscribed IS NOT NULL ORDER BY rowid");
}
