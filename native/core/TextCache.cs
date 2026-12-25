namespace RHarness.Core;

/// <summary>
/// In-memory LRU cache bounded by total UTF-16 code units, always retaining the most recently inserted entry.
/// </summary>
public sealed class TextCache
{
    private readonly int _limit;
    private readonly Dictionary<string, LinkedListNode<KeyValuePair<string, string>>> _nodes = new();
    private readonly LinkedList<KeyValuePair<string, string>> _order = new();
    private long _size;

    public TextCache(int limit)
    {
        _limit = limit;
    }

    public string? Get(string key)
    {
        if (!_nodes.TryGetValue(key, out var node)) return null;
        _order.Remove(node);
        _order.AddLast(node);
        return node.Value.Value;
    }

    public void Set(string key, string text)
    {
        if (_nodes.TryGetValue(key, out var existing))
        {
            _size -= existing.Value.Value.Length;
            _order.Remove(existing);
            _nodes.Remove(key);
        }
        var node = _order.AddLast(new KeyValuePair<string, string>(key, text));
        _nodes[key] = node;
        _size += text.Length;
        while (_order.First is not null && _size > _limit && !ReferenceEquals(_order.First, node))
        {
            var oldest = _order.First;
            _order.RemoveFirst();
            _nodes.Remove(oldest.Value.Key);
            _size -= oldest.Value.Value.Length;
        }
    }

    /// <summary>Entries ordered from least to most recently used.</summary>
    public IEnumerable<KeyValuePair<string, string>> Entries() => _order;
}
