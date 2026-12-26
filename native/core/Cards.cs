using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace RHarness.Core;

/// <summary>
/// Compact, bounded model-facing projections of triggers, tickets, threads and decisions; full texts stay behind
/// readable resources (ported from src/app/cards.ts).
/// </summary>
public static class Cards
{
    public const int Inputs = 10;
    public const int Assignments = 3;
    private const int InputText = 80;
    private const int PreviewChars = 160;
    private const int AssignmentPreviewChars = 100;

    private static readonly Regex Whitespace = new(@"\s+", RegexOptions.Compiled | RegexOptions.CultureInvariant);

    /// <summary>Collapses whitespace and truncates text for display previews while keeping code, angle brackets and links intact.</summary>
    public static string Preview(string text)
    {
        var collapsed = Whitespace.Replace(text, " ");
        return collapsed.Length <= PreviewChars ? collapsed : collapsed[..PreviewChars];
    }

    public static string Preview(string text, int limit)
    {
        var collapsed = Whitespace.Replace(text, " ");
        return collapsed.Length <= limit ? collapsed : collapsed[..limit];
    }

    public static JsonObject TriggerCard(Trigger trigger, TriggerDisposition? disposition = null)
    {
        var card = new JsonObject
        {
            ["trigger_id"] = trigger.Id,
            ["source"] = trigger.Source,
        };
        if (!string.IsNullOrEmpty(trigger.Url)) card["source_url"] = trigger.Url;
        card["actor"] = trigger.Actor.Id;
        card["thread"] = Model.ThreadKey(trigger.Threads[0]);
        card["human"] = trigger.Human;
        card["at"] = trigger.At;
        card["preview"] = Preview(trigger.Text);
        card["chars"] = trigger.Text.Length;
        card["read"] = $"trigger/{trigger.Id}";
        if (disposition is not null)
        {
            var body = new JsonObject();
            if (disposition.Filtered is not null) body["filtered"] = Reasons.Text(disposition.Filtered);
            if (!string.IsNullOrEmpty(disposition.DecisionId)) body["decision_id"] = disposition.DecisionId;
            var fanout = new JsonArray();
            foreach (var id in disposition.Fanout) fanout.Add(id);
            body["delivered_to"] = fanout;
            card["disposition"] = body;
        }
        return card;
    }

    /// <summary>The states a ticket card shows: an open ticket's stage, and an ended ticket's outcome.</summary>
    public static readonly IReadOnlyList<string> TicketStates = new[]
    {
        "person/delivery", "person/answer", "person/review", "person/blocked", "person/failed", "working", "working/queued",
        "idle", "completed", "merged", "closed", "dropped", "stopped",
    };

    public static string CardState(Ticket ticket)
    {
        if (ticket.Ended is not null) return ticket.Ended.Outcome;
        var stage = Stage.TicketStageOf(ticket);
        if (stage.Stage == "person") return $"person/{stage.Action}";
        return stage.Stage == "idle" ? "idle" : stage.Stage == "working" && !string.IsNullOrEmpty(stage.Action) ? "working/queued" : "working";
    }

    /// <summary>Parses a ticket's latest bound PR number from its follows (open ones first, then any).</summary>
    public static int? PullOf(Ticket ticket)
    {
        var pulls = PullsOf(ticket, open: true);
        if (pulls.Count == 0) pulls = PullsOf(ticket, open: false);
        return pulls.Count == 0 ? null : pulls[^1];
    }

    private static List<int> PullsOf(Ticket ticket, bool open)
    {
        var result = new List<int>();
        foreach (var follow in ticket.Follows ?? new List<Follow>())
        {
            if (open && follow.Closed is not null) continue;
            if (!follow.Thread.StartsWith("github:", StringComparison.Ordinal)) continue;
            var suffix = follow.Thread["github:".Length..];
            if (int.TryParse(suffix, NumberStyles.None, CultureInfo.InvariantCulture, out var number)) result.Add(number);
        }
        return result;
    }

    public static JsonObject TicketCard(Ticket ticket)
    {
        var card = new JsonObject
        {
            ["ticket_id"] = ticket.Id,
            ["title"] = ticket.Title,
            ["state"] = CardState(ticket),
            ["strength"] = ticket.Mandate.Strength == Strength.Explicit ? "explicit" : "inferred",
        };
        var pull = PullOf(ticket);
        if (pull is not null) card["pr_number"] = pull.Value;
        if (ticket.Ended is not null)
        {
            var ended = new JsonObject
            {
                ["at"] = ticket.Ended.At,
                ["by"] = ticket.Ended.By,
                ["reason"] = ticket.Ended.Reason ?? ticket.Ended.Outcome,
            };
            card["ended"] = ended;
        }
        if (ticket.Attention is not null)
        {
            var attention = new JsonObject { ["question"] = ticket.Attention.Question };
            if (!string.IsNullOrEmpty(ticket.Attention.TriggerId)) attention["trigger_id"] = ticket.Attention.TriggerId;
            card["attention"] = attention;
        }
        card["preview"] = Preview(Model.LatestReport(ticket)?.Summary ?? "");
        card["read"] = $"ticket/{ticket.Id}";
        return card;
    }

    /// <summary>Resource path under which a worker session reads the full text of a ticket input.</summary>
    public static string InputResource(string ticketId, string inputId) => $"ticket/{ticketId}/input/{Ids.Key(inputId)}";

    /// <summary>Summarizes a ticket input inline for short text or as a resource reference, omitting decision IDs for worker Sessions.</summary>
    public static JsonObject InputLine(Ticket ticket, TicketInput input, bool worker = false)
    {
        var read = new JsonObject { ["read"] = InputResource(ticket.Id, input.Id) };
        var line = new JsonObject
        {
            ["kind"] = input.Kind,
            ["at"] = input.At,
        };
        if (input.Kind is "trigger" or "resumed")
        {
            if (input.TriggerId is not null) line["trigger_id"] = input.TriggerId;
        }
        else if (input.Kind == "reopen" && !worker)
        {
            if (input.DecisionId is not null) line["decision_id"] = input.DecisionId;
        }
        else if (input.Kind != "text")
        {
            foreach (var pair in read) line[pair.Key] = pair.Value?.DeepClone();
        }
        else
        {
            var text = input.Text ?? "";
            if (text.Length <= InputText)
            {
                line["text"] = text;
            }
            else
            {
                line["preview"] = Preview(text, InputText);
                line["chars"] = text.Length;
                foreach (var pair in read) line[pair.Key] = pair.Value?.DeepClone();
            }
        }
        if (ticket.Undelivered.Contains(input.Id)) line["undelivered"] = true;
        return line;
    }

    public static JsonObject AssignmentLine(Ticket ticket, Assignment item)
    {
        var line = new JsonObject
        {
            ["id"] = item.Id,
            ["state"] = item.State,
            ["at"] = item.CreatedAt,
        };
        if (!string.IsNullOrEmpty(item.EndedReason)) line["ended_reason"] = Reasons.Text(new Reason(item.EndedReason!));
        if (item.Report is not null)
        {
            line["report"] = new JsonObject
            {
                ["state"] = item.Report.State,
                ["at"] = item.Report.At,
                ["preview"] = Preview(item.Report.Summary, AssignmentPreviewChars),
                ["chars"] = item.Report.Summary.Length,
                ["read"] = $"ticket/{ticket.Id}/report/{item.Id}",
            };
        }
        return line;
    }

    public static JsonObject NewestPage<T>(IReadOnlyList<T> items, int offset, int size, Func<T, JsonObject> line, string next)
    {
        var newest = items.Reverse().ToList();
        var more = offset + size < newest.Count;
        var page = new JsonObject
        {
            ["items"] = new JsonArray(newest.Skip(offset).Take(size).Select(item => (JsonNode?)line(item)).ToArray()),
        };
        if (more)
        {
            page["next_resource"] = next;
            page["next_offset"] = offset + size;
        }
        return page;
    }

    public sealed class TicketThread
    {
        public string Thread { get; set; } = "";
        public bool Context { get; set; }
        public bool Bound { get; set; }
    }

    /// <summary>Projects a ticket with its linked triggers, threads and first pages of assignments and inputs, omitting decision IDs for workers.</summary>
    public static JsonObject TicketDetails(Ticket ticket, IReadOnlyList<TicketThread> threads, IReadOnlyList<Trigger> batch, bool worker = false)
    {
        var card = TicketCard(ticket);
        // Drop card preview because the latest report's preview is already shown on the first assignment entry.
        card.Remove("preview");
        var result = new JsonObject
        {
            ["ticket_id"] = card["ticket_id"]?.DeepClone(),
            ["title"] = card["title"]?.DeepClone(),
            ["state"] = card["state"]?.DeepClone(),
            ["strength"] = card["strength"]?.DeepClone(),
        };
        foreach (var key in new[] { "pr_number", "ended", "attention" })
            if (card.TryGetPropertyValue(key, out var value)) result[key] = value?.DeepClone();
        result["read"] = card["read"]?.DeepClone();
        result["trigger_id"] = ticket.Origin.TriggerId;
        if (batch.Count > 0) result["batch"] = new JsonArray(batch.Select(item => (JsonNode?)BatchLine(item)).ToArray());
        if (!worker) result["decision_id"] = ticket.DecisionId;
        result["threads"] = new JsonArray(threads.Select(thread =>
        {
            var item = new JsonObject { ["thread"] = thread.Thread };
            if (thread.Context) item["context"] = true;
            if (thread.Bound) item["bound"] = true;
            return (JsonNode?)item;
        }).ToArray());
        result["directory"] = ticket.Execution?.Directory;
        result["scope"] = ticket.Mandate.Scope;
        result["requested_by"] = ticket.Mandate.Actor.Id;
        result["assignments"] = NewestPage(ticket.Assignments, 0, Assignments, item => AssignmentLine(ticket, item), $"ticket/{ticket.Id}/assignments");
        result["inputs"] = NewestPage(ticket.Inputs, 0, Inputs, input => InputLine(ticket, input, worker), $"ticket/{ticket.Id}/inputs");
        result["assignment"] = $"ticket/{ticket.Id}/assignment";
        result["result"] = $"ticket/{ticket.Id}/result";
        result["transcript"] = $"ticket/{ticket.Id}/transcript";
        return result;
    }

    public static JsonObject ThreadCard(Thread thread, string label)
    {
        var card = new JsonObject
        {
            ["thread"] = thread.Key,
            ["label"] = label,
            ["source"] = thread.Ref.Source,
            ["tickets"] = new JsonArray(thread.Subscriptions.Select(id => (JsonNode?)id).ToArray()),
        };
        if (thread.Evaluating is not null)
            card["evaluating"] = new JsonObject
            {
                ["since"] = thread.Evaluating.StartedAt,
                ["deadline"] = thread.Evaluating.Deadline,
            };
        card["pending"] = thread.Pending.Count;
        if (thread.Meta.TryGetPropertyValue("pollError", out var pollError) && pollError is not null)
            card["error"] = Preview(pollError.ToString());
        if (thread.Meta.TryGetPropertyValue("url", out var url) && url is not null) card["url"] = url.DeepClone();
        card["read"] = $"thread/{thread.Key}";
        return card;
    }

    public static JsonObject DecisionCard(Decision decision)
    {
        var card = new JsonObject
        {
            ["decision_id"] = decision.Id,
            ["kind"] = decision.Kind,
            ["reason"] = Reasons.Text(decision.Reason),
            ["strength"] = decision.Strength == Strength.Explicit ? "explicit" : "inferred",
            ["thread"] = decision.ThreadKey,
            ["trigger_ids"] = new JsonArray(decision.TriggerIds.Select(id => (JsonNode?)id).ToArray()),
        };
        if (!string.IsNullOrEmpty(decision.TicketId)) card["ticket_id"] = decision.TicketId;
        card["at"] = decision.At;
        card["read"] = $"decision/{decision.Id}";
        return card;
    }

    public static JsonObject DecisionDetails(Decision decision)
    {
        var card = DecisionCard(decision);
        if (decision.Mandate is not null)
        {
            var mandate = JsonNode.Parse(StoreJson.Serialize(decision.Mandate))!.AsObject();
            mandate.Remove("policyVersion");
            card["mandate"] = mandate;
        }
        if (decision.Audit is not null) card["audit"] = decision.Audit.DeepClone();
        return card;
    }

    /// <summary>Slices text by UTF-16 code units so concatenated pages reconstruct the exact string.</summary>
    public static JsonObject TextPage(string resource, string text, int offset, int limit)
    {
        var end = Math.Min(text.Length, offset + limit);
        return new JsonObject
        {
            ["resource"] = resource,
            ["offset"] = offset,
            ["total_chars"] = text.Length,
            ["next_offset"] = end < text.Length ? end : null,
            ["text"] = text[offset..end],
        };
    }

    public static JsonObject RelatedTickets(IReadOnlyList<Ticket> tickets)
    {
        var order = tickets
            .Select((ticket, index) => (Ticket: ticket, Index: index))
            .OrderBy(item => item.Ticket.Ended is null ? 0 : 1)
            .ThenByDescending(item => item.Ticket.CreatedAt, StringComparer.Ordinal)
            .Select(item => item.Ticket)
            .ToList();
        return new JsonObject
        {
            ["related_tickets"] = new JsonArray(order.Take(8).Select(ticket => (JsonNode?)TicketCard(ticket)).ToArray()),
            ["tickets_total"] = tickets.Count,
        };
    }

    /// <summary>Formats a peer trigger from the ticket's acceptance batch with author, timestamp, 160-character preview and read resource path.</summary>
    public static JsonObject BatchLine(Trigger trigger) => new()
    {
        ["trigger_id"] = trigger.Id,
        ["from"] = trigger.Actor.Id,
        ["at"] = trigger.At,
        ["preview"] = Preview(trigger.Text),
        ["read"] = $"trigger/{trigger.Id}",
    };
}
