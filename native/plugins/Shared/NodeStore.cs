using Microsoft.Data.Sqlite;
using System.Text.Json.Nodes;

internal sealed class NodeStore(string directory)
{
    private readonly string database = Path.Combine(directory, "orchestrator.sqlite");

    internal JsonNode? Get(string key)
    {
        return Read(records => records?.Get(key));
    }

    internal T Read<T>(Func<Records?, T> action)
    {
        if (!File.Exists(database)) return action(null);
        using var db = Open(false);
        using var tx = db.BeginTransaction(deferred: true);
        return action(new Records(db, tx));
    }

    internal T Atomic<T>(Func<Records, T> action)
    {
        using var db = Open(true);
        using var tx = db.BeginTransaction(deferred: false);
        var value = action(new Records(db, tx));
        tx.Commit();
        return value;
    }

    private SqliteConnection Open(bool write)
    {
        var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = database,
            Mode = write ? SqliteOpenMode.ReadWriteCreate : SqliteOpenMode.ReadOnly,
            Pooling = false,
            DefaultTimeout = 3
        }.ToString());
        db.Open();
        if (write)
        {
            using var schema = db.CreateCommand();
            schema.CommandText = "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value TEXT NOT NULL)";
            schema.ExecuteNonQuery();
        }
        return db;
    }

    internal sealed class Records(SqliteConnection db, SqliteTransaction? transaction)
    {
        private SqliteCommand Command(string sql, string key)
        {
            var cmd = db.CreateCommand();
            cmd.Transaction = transaction;
            cmd.CommandText = sql;
            cmd.Parameters.AddWithValue("$key", key);
            return cmd;
        }
        internal JsonNode? Get(string key)
        {
            using var cmd = Command("SELECT value FROM kv WHERE key=$key", key);
            return cmd.ExecuteScalar() is string json ? JsonNode.Parse(json) : null;
        }
        internal List<string> Keys(string prefix)
        {
            using var cmd = Command("SELECT key FROM kv WHERE substr(key,1,length($key))=$key ORDER BY key", prefix);
            using var rows = cmd.ExecuteReader();
            var keys = new List<string>();
            while (rows.Read()) keys.Add(rows.GetString(0));
            return keys;
        }
        internal void Set(string key, JsonNode value)
        {
            using var cmd = Command("INSERT INTO kv(key,value) VALUES($key,$value) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key);
            cmd.Parameters.AddWithValue("$value", value.ToJsonString());
            cmd.ExecuteNonQuery();
        }
        internal void Delete(string key)
        {
            using var cmd = Command("DELETE FROM kv WHERE key=$key", key);
            cmd.ExecuteNonQuery();
        }
    }
}
