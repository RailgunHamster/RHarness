namespace RHarness.Core;

/// <summary>The Engine's messages to Channels, each by the rule that allows it.</summary>
public sealed class Replies : EnginePart
{
    public Replies(EngineOptions options) : base(options) { }

    /// <summary>Queue a message for the Channel its purpose names.</summary>
    public Reply Reply(ReplyRequest request)
        => request.Purpose == "acknowledgement" ? Acknowledge(request) : Answer(request);

    /// <summary>Queue the acknowledgement an accept carries where the message that started the ticket was written.</summary>
    public void AcknowledgeAccepted(string ticketId, Trigger trigger, string text)
    {
        if (trigger.Channel is not null && trigger.Human)
            Options.Outbox.Send(new OutboundMessage
            {
                Id = Ids.Key("ack", trigger.Id),
                Channel = trigger.Channel,
                Text = text,
                Kind = "acknowledgement",
                TicketId = ticketId,
            });
    }

    /// <summary>Withdraw a ticket's question for a person from the outbox.</summary>
    public void WithdrawAttention(string attentionId)
        => Options.Outbox.Withdraw(Ids.Key("attention-reply", attentionId));

    private Reply Acknowledge(ReplyRequest request)
    {
        var ticket = Require(request.TicketId ?? "");
        if (!Model.LiveTicket(ticket)) throw new UserError("ackEnded");
        var trigger = Repo.Triggers.Get(request.TriggerId ?? "");
        if (trigger is null) throw new UserError("unknownTrigger");
        // Context-only threads are read-only and cannot receive acknowledgements.
        if (!Reaches(ticket, trigger, false)) throw new UserError("notReached");
        if (trigger.Channel is null) throw new UserError("ackNoChannel");
        var id = Ids.Key("ack", trigger.Id);
        var existing = Options.Outbox.Status(id);
        if (existing is null && !trigger.Human) throw new UserError("ackNotPerson");
        // Preserve the automatic or first queued acknowledgement.
        if (existing is null)
            Options.Outbox.Send(new OutboundMessage
            {
                Id = id,
                Channel = trigger.Channel,
                Text = request.Text,
                Kind = "acknowledgement",
                TicketId = ticket.Id,
            });
        TakeUp(ticket.Id, trigger.Id);
        return new Reply { Id = id, Status = Options.Outbox.Status(id) ?? ReplyStatus.Pending, Reused = existing is not null };
    }

    private Reply Answer(ReplyRequest request)
    {
        var trigger = !string.IsNullOrEmpty(request.TriggerId) ? Repo.Triggers.Get(request.TriggerId) : null;
        if (!string.IsNullOrEmpty(request.TriggerId) && trigger is null) throw new UserError("unknownTrigger");
        var ticket = !string.IsNullOrEmpty(request.TicketId)
            ? Require(request.TicketId)
            : trigger is not null ? Repo.Tickets.List().FirstOrDefault(item => Reaches(item, trigger)) : null;
        if (request.Purpose == "result")
        {
            var outcome = ticket is not null ? Model.TicketOutcome(ticket) : null;
            var reported = ticket is not null && Model.LiveTicket(ticket)
                && Model.LatestAssignment(ticket)?.Report?.State == "ready";
            var ready = outcome is "merged" or "completed" or "dropped" || reported;
            if (ticket is null || !ready) throw new UserError("notReady");
        }
        var attention = request.Purpose == "attention" ? ticket?.Attention : null;
        // Attention replies must match the ticket's currently open question text.
        if (request.Purpose == "attention" && (attention is null || attention.Question != request.Question))
            throw new UserError("notAttention");
        if (request.Purpose == "answer" && trigger?.Human != true) throw new UserError("notQuestion");
        var id = attention is not null
            ? Ids.Key("attention-reply", attention.Id)
            : Ids.Key("reply", trigger?.Id ?? ticket?.Id ?? "", request.Text);
        var existing = Options.Outbox.Status(id);
        var answerReady = ticket is null || trigger is null || ticket.Answers?.Contains(trigger.Id) == true;
        if (request.Purpose == "answer" && !answerReady && existing is null) throw new UserError("noAnswer");
        var asker = !string.IsNullOrEmpty(attention?.TriggerId) ? Repo.Triggers.Get(attention!.TriggerId!) : null;
        var channel = request.Purpose == "answer"
            ? trigger!.Channel
            : asker?.Channel ?? (ticket is not null ? SourceChannel(ticket) : null);
        if (channel is null) throw new UserError("noChannel");
        Options.Outbox.Send(new OutboundMessage
        {
            Id = id,
            Channel = channel,
            Text = request.Text,
            Kind = "reply",
            TicketId = ticket?.Id,
        });
        if (request.Purpose == "answer" && ticket is not null && trigger is not null
            && ticket.Answers?.Contains(trigger.Id) == true)
        {
            ticket.Answers = ticket.Answers.Where(item => item != trigger.Id).ToList();
            Repo.Tickets.Save(ticket);
        }
        return new Reply { Id = id, Status = Options.Outbox.Status(id) ?? ReplyStatus.Pending, Reused = existing is not null };
    }

    /// <summary>The conversation a ticket started in: its origin Trigger's Channel, else its first Channel.</summary>
    private ChannelRef? SourceChannel(Ticket ticket) => Source(ticket)?.Channel ?? ticket.Channels.FirstOrDefault();
}
