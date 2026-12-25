namespace RHarness.Core;

/// <summary>Health of one component, shown in the overview and source status panels.</summary>
public sealed class Health
{
    /// <summary>starting | ready | paused | error</summary>
    public string State { get; set; } = "";
    public string Detail { get; set; } = "";
    public string? At { get; set; }
    public string? Code { get; set; }
    public Dictionary<string, string>? Values { get; set; }
}

public interface IHealthEntry
{
    Health? Get();
    void Set(Health health);
    /// <summary>Unregisters the entry from the board; subsequent Set calls become no-ops.</summary>
    void Release();
}

/// <summary>Central registry of component health entries, enforcing single-writer ownership per entry name.</summary>
public sealed class HealthBoard
{
    private readonly Dictionary<string, Health> _entries = new();
    private readonly HashSet<string> _claimed = new();

    public IHealthEntry Claim(string name, Health? initial = null)
    {
        if (_claimed.Contains(name)) throw new InvalidOperationException($"The health entry {name} is reported by another part");
        _claimed.Add(name);
        if (initial is not null) _entries[name] = initial;
        return new Entry(this, name);
    }

    public IReadOnlyDictionary<string, Health> All => _entries;

    internal Health? Read(string name) => _entries.TryGetValue(name, out var health) ? health : null;
    internal void Write(string name, Health health) => _entries[name] = health;
    internal void Remove(string name)
    {
        _claimed.Remove(name);
        _entries.Remove(name);
    }

    private sealed class Entry : IHealthEntry
    {
        private readonly HealthBoard _board;
        private readonly string _name;
        private bool _held = true;

        public Entry(HealthBoard board, string name)
        {
            _board = board;
            _name = name;
        }

        public Health? Get() => _board.Read(_name);

        public void Set(Health health)
        {
            if (_held) _board.Write(_name, health);
        }

        public void Release()
        {
            if (!_held) return;
            _held = false;
            _board.Remove(_name);
        }
    }
}
