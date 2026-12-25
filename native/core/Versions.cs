namespace RHarness.Core;

/// <summary>Key-value storage contract used by versioned records; the SQLite Store implements it later.</summary>
public interface IKvStore
{
    bool TryGet<T>(string key, out T value);
    void Set<T>(string key, T value);
    IReadOnlyList<string> Keys(string prefix);
    T Atomic<T>(Func<T> work);

    void Atomic(Action work) => Atomic<object?>(() =>
    {
        work();
        return null;
    });
}

public interface IVersionedRecord
{
    int Revision { get; }
}

/// <summary>
/// Manages numbered snapshots of a versioned record in the key-value store with a pointer key tracking the active revision.
/// Each save writes a new snapshot and advances the pointer atomically, keeping full history.
/// </summary>
public sealed class Versions<T> where T : class, IVersionedRecord
{
    private readonly IKvStore _store;
    private readonly string _pointer;
    private readonly string _prefix;
    private readonly Func<int, string> _family;

    public Versions(IKvStore store, string pointer, string prefix, Func<int, string>? family = null)
    {
        _store = store;
        _pointer = pointer;
        _prefix = prefix;
        _family = family ?? (revision => prefix + revision.ToString(System.Globalization.CultureInfo.InvariantCulture));
    }

    /// <summary>Current revision number, or 0 before the first save.</summary>
    public int Revision() => _store.TryGet<int>(_pointer, out var revision) ? revision : 0;

    /// <summary>Current snapshot, or null before the first save.</summary>
    public T? Current()
    {
        if (!_store.TryGet<int>(_pointer, out var revision)) return null;
        return Get(revision);
    }

    public T? Get(int revision) => _store.TryGet<T>(_family(revision), out var value) ? value : null;

    public T Save(Func<int, T> make)
    {
        return _store.Atomic(() =>
        {
            var version = make(Revision() + 1);
            _store.Set(_family(version.Revision), version);
            _store.Set(_pointer, version.Revision);
            return version;
        });
    }

    /// <summary>Stores a snapshot without advancing the current revision pointer.</summary>
    public void Keep(T version) => _store.Set(_family(version.Revision), version);

    public IReadOnlyList<T> List(int? limit = null)
    {
        var items = new List<T>();
        foreach (var name in _store.Keys(_prefix))
            if (_store.TryGet<T>(name, out var value) && value is not null) items.Add(value);
        return items.OrderByDescending(item => item.Revision).Take(limit ?? int.MaxValue).ToList();
    }
}
