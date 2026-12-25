namespace RHarness.Core;

/// <summary>Sources port used by the Outbox to check availability and deliver messages.</summary>
public interface IOutboxSources
{
    /// <summary>True when the Source for the message's channel is installed and enabled.</summary>
    bool InstanceEnabled(string source);
    bool ChannelAllowed(ChannelRef channel);
    /// <summary>Delivers a message; returns "sent", "gone" (permanently unreachable) or "waiting" (not installed now).</summary>
    Task<string> Send(OutboundMessage message, Commands commands, object? state);
}

public sealed class OutboxHost
{
    public Store Store { get; init; } = null!;
    public Effects Effects { get; init; } = null!;
    public IOutboxSources Sources { get; init; } = null!;
    public Commands Commands { get; init; } = null!;
    public object? State { get; init; }
    public Func<bool> Paused { get; init; } = () => false;
}

/// <summary>
/// Persists outbound channel messages as receipts and delivers them sequentially through Effects and the Source port.
/// Implements the core Outbox port for Engine and source contexts, ensuring per-conversation ordering for each ticket
/// until an earlier message fails repeatedly. Messages wait while processing is paused or their source is unavailable,
/// and settle as dropped when the target conversation is ignored or gone.
/// </summary>
public sealed class Outbox : IOutbox
{
    private readonly OutboxHost _host;

    public Outbox(OutboxHost host)
    {
        _host = host;
        host.Effects.Handle("reply", new EffectHandler
        {
            Run = (_, id) => DeliverAsync(id),
            Limit = () => host.Paused() ? 0 : 1,
            RetryInitialMs = 5000,
            RetryMaxMs = 300_000,
        });
    }

    /// <summary>Record a message receipt and enqueue its delivery effect atomically; duplicate message IDs are ignored.</summary>
    public void Send(OutboundMessage message)
    {
        // Validate IM reply length here; acknowledgements are already validated when decided.
        if (message.Kind == "reply" && message.Channel.Source == "feishu") TextUtil.CheckedImText(message.Text);
        _host.Store.Atomic(() =>
        {
            if (_host.Store.AddReceipt(message)) _host.Effects.Enqueue("reply", message.Id, new { });
        });
    }

    public ReplyStatus? Status(string id) => _host.Store.GetReceipt(id)?.Status;

    public void Withdraw(string id)
    {
        _host.Store.Atomic(() =>
        {
            if (_host.Store.WithdrawReceipt(id)) _host.Effects.Cancel("reply", id);
        });
    }

    /// <summary>Resolves once reply effects that can run now have delivered.</summary>
    public Task SentAsync() => _host.Effects.IdleAsync("reply");

    private async Task DeliverAsync(string id)
    {
        var receipt = _host.Store.GetReceipt(id);
        if (receipt is null || receipt.Status != ReplyStatus.Pending) return;
        if (!_host.Sources.InstanceEnabled(receipt.Channel.Source))
            throw new Later("The Source is off or not installed");
        // Hold later messages for the same ticket and conversation behind an earlier pending message until it exceeds the failure threshold.
        if (_host.Store.ReceiptBehind(id, Effects.FailuresBeforeError))
            throw new Later("An earlier message of this ticket to this conversation waits");
        if (!_host.Sources.ChannelAllowed(receipt.Channel))
        {
            _host.Store.SettleReceipt(receipt, "channelIgnored");
            return;
        }
        // A permanently unreachable target (such as a recalled message or deleted Issue) settles as channelGone so its receipt prevents retries.
        var result = await _host.Sources.Send(receipt, _host.Commands, _host.State).ConfigureAwait(false);
        if (result == "waiting") throw new Later("The Source is not installed");
        _host.Store.SettleReceipt(receipt, result == "gone" ? "channelGone" : "sent");
    }
}
