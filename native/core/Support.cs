using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace RHarness.Core;

/// <summary>Synchronous side-effect-free utility functions shared by the domain core.</summary>
public static class JsonTools
{
    /// <summary>Deep clone of a JSON object, matching structuredClone for the JSON-shaped state the core holds.</summary>
    public static JsonObject Clone(JsonObject? value)
        => value is null ? new JsonObject() : JsonNode.Parse(value.ToJsonString())!.AsObject();

    public static JsonObject? CloneOrNull(JsonObject? value)
        => value is null ? null : JsonNode.Parse(value.ToJsonString())!.AsObject();
}

/// <summary>Content-derived identifiers, identical to the TypeScript implementation.</summary>
public static class Ids
{
    /// <summary>SHA-256 of JSON.stringify(values), first 32 hex characters.</summary>
    public static string Key(params string[] values)
    {
        var json = "[" + string.Join(",", values.Select(Quote)) + "]";
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(json));
        return Convert.ToHexString(hash).ToLowerInvariant()[..32];
    }

    private static string Quote(string value)
    {
        var sb = new StringBuilder(value.Length + 2);
        sb.Append('"');
        for (var i = 0; i < value.Length; i++)
        {
            var c = value[i];
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                    else if (char.IsSurrogate(c))
                    {
                        if (char.IsHighSurrogate(c) && i + 1 < value.Length && char.IsLowSurrogate(value[i + 1]))
                        {
                            sb.Append(c).Append(value[++i]);
                        }
                        else sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                    }
                    else sb.Append(c);
                    break;
            }
        }
        return sb.Append('"').ToString();
    }
}

/// <summary>JavaScript Date.parse / Date#toISOString compatible helpers for the common timestamp forms the state uses.</summary>
public static class JsDate
{
    private static readonly Regex Iso = new(
        @"^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?(?:(Z)|([+-])(\d{2}):?(\d{2}))?$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    /// <summary>Milliseconds since the epoch, or null when the text does not parse (NaN in JS).</summary>
    public static double? Parse(string? value)
    {
        if (value is null) return null;
        var text = value.Trim();
        if (text.Length == 0) return null;
        var match = Iso.Match(text);
        if (match.Success)
        {
            try
            {
                var year = int.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture);
                var month = int.Parse(match.Groups[2].Value, CultureInfo.InvariantCulture);
                var day = int.Parse(match.Groups[3].Value, CultureInfo.InvariantCulture);
                var hasTime = match.Groups[4].Success;
                if (!hasTime)
                {
                    var dateOnly = new DateTime(year, month, day, 0, 0, 0, DateTimeKind.Utc);
                    return new DateTimeOffset(dateOnly).ToUnixTimeMilliseconds();
                }
                var hour = int.Parse(match.Groups[4].Value, CultureInfo.InvariantCulture);
                var minute = int.Parse(match.Groups[5].Value, CultureInfo.InvariantCulture);
                var second = match.Groups[6].Success ? int.Parse(match.Groups[6].Value, CultureInfo.InvariantCulture) : 0;
                var millis = 0;
                if (match.Groups[7].Success)
                {
                    var fraction = match.Groups[7].Value;
                    millis = int.Parse((fraction + "000")[..3], CultureInfo.InvariantCulture);
                }
                var clock = new DateTime(year, month, day, hour, minute, second, DateTimeKind.Unspecified)
                    .AddMilliseconds(millis);
                if (match.Groups[8].Success)
                    return new DateTimeOffset(clock, TimeSpan.Zero).ToUnixTimeMilliseconds();
                if (match.Groups[9].Success)
                {
                    var sign = match.Groups[9].Value == "-" ? -1 : 1;
                    var offsetHours = int.Parse(match.Groups[10].Value, CultureInfo.InvariantCulture);
                    var offsetMinutes = int.Parse(match.Groups[11].Value, CultureInfo.InvariantCulture);
                    return new DateTimeOffset(clock, TimeSpan.FromMinutes(sign * (offsetHours * 60 + offsetMinutes))).ToUnixTimeMilliseconds();
                }
                // No timezone: JavaScript reads the wall-clock time in the machine's local zone.
                return new DateTimeOffset(DateTime.SpecifyKind(clock, DateTimeKind.Local)).ToUnixTimeMilliseconds();
            }
            catch (ArgumentOutOfRangeException)
            {
                // fall through to the general parser
            }
        }
        if (DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeLocal | DateTimeStyles.AllowWhiteSpaces, out var parsed))
            return parsed.ToUnixTimeMilliseconds();
        return null;
    }

    public static string ToIso(long milliseconds)
        => DateTimeOffset.FromUnixTimeMilliseconds(milliseconds)
            .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

    public static string IsoTime(string value)
    {
        var parsed = Parse(value);
        return parsed is null ? value : ToIso((long)parsed.Value);
    }

    public static string NowIso() => ToIso(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

    /// <summary>Compare two timestamps as instants; null when either does not parse (NaN comparisons are false).</summary>
    public static int? Compare(string? a, string? b)
    {
        var left = Parse(a);
        var right = Parse(b);
        if (left is null || right is null) return null;
        return left.Value.CompareTo(right.Value);
    }
}

/// <summary>Fixed refusal codes with their category and English template.</summary>
public static class UserErrors
{
    public static readonly IReadOnlyDictionary<string, (bool Missing, string Template)> Table =
        new Dictionary<string, (bool, string)>
        {
            ["unknownTicket"] = (true, "Unknown ticket"),
            ["unknownProblem"] = (true, "Unavailable Eval not found"),
            ["unknownTrigger"] = (true, "Unknown trigger"),
            ["unknownAssignment"] = (true, "Unknown assignment"),
            ["unknownBlock"] = (true, "Unknown settings block: {block}"),
            ["unknownPromptRevision"] = (true, "Unknown prompt revision {revision}"),
            ["unknownPromptPart"] = (false, "Unknown built-in prompt part {part}"),
            ["ticketEnded"] = (false, "Ticket has ended"),
            ["assignmentEnded"] = (false, "Assignment has ended; a newer assignment owns this ticket"),
            ["evalFinished"] = (false, "Eval {eval} has finished or a later eval replaced it; decide the trigger's current eval"),
            ["notAdmissible"] = (false, "Trigger is not admissible: {reason}"),
            ["notExplicit"] = (false, "An accept through orchestrator_route is for explicit requests from allowed senders; assess proactive candidates with orchestrator_eval and orchestrator_eval_decide"),
            ["ticketStopped"] = (false, "A person stopped this ticket; new work needs an accept through orchestrator_route"),
            ["mandateRevoked"] = (false, "The current policy no longer holds this ticket's mandate; new work needs an accept through orchestrator_route"),
            ["notRetryable"] = (false, "Only an open ticket can be retried, and only when its worker last reported failed or blocked and no person has sent a message since, or when delivering an Input to its worker failed"),
            ["sourceThread"] = (false, "This is the thread the ticket started on; it stays subscribed"),
            ["followedThread"] = (false, "This thread is the ticket's own, such as its pull request's; it stays subscribed"),
            ["notFollowing"] = (false, "This ticket does not follow that thread"),
            ["questionWithResult"] = (false, "A question for a person cannot also be a ready result or an answer; report it separately"),
            ["askerWithoutQuestion"] = (false, "The message that raised a question needs the question it raised"),
            ["notAsker"] = (false, "A question must name the person's message that raised it, which reached this ticket"),
            ["notAnswerable"] = (false, "An answer must name the person's question it answers, which reached this ticket"),
            ["ackEnded"] = (false, "Ticket ended; do not acknowledge historical requests"),
            ["notReached"] = (false, "Trigger does not belong to this worker"),
            ["handedBack"] = (false, "This ticket handed that trigger back already"),
            ["handedBackHere"] = (false, "The worker of this ticket handed that trigger back as beyond it: accept it as new work, attach it to another ticket, or ignore it"),
            ["workerDecides"] = (false, "This message reached ticket {tickets} on its thread: its worker decides whether it belongs there and hands back what does not, which then arrives as a candidate. Only a stop goes through orchestrator_route, with kind stop"),
            ["ackNoChannel"] = (false, "Acknowledgement requires an assigned human source message"),
            ["ackNotPerson"] = (false, "Use the original human trigger, not a bot, CI or worker report"),
            ["notReady"] = (false, "Ticket is not ready for delivery. Keep progress internal and wait for a verified ready report; do not relabel progress as an answer or send it through another channel."),
            ["notAttention"] = (false, "Attention requires the ticket's current attention question in human_action. Routine unfinished work stays internal."),
            ["notQuestion"] = (false, "An answer must target the original human question, not a worker report or automated trigger"),
            ["noAnswer"] = (false, "No worker answer is ready for this human trigger. Wait for the worker's report, or request one with orchestrator_ticket_request_status, which acts only on a worker that reported waiting; ordinary progress cannot be relabelled as an answer."),
            ["noChannel"] = (false, "No reply channel for this ticket or trigger"),
            ["panelOnlyEnvironment"] = (false, "The execution environment (ticket directory, prepare command, blocked commands) can only be changed in the management panel"),
            ["panelOnlyAccounts"] = (false, "Source fields that setup reads, such as account CLIs, can only be changed in the management panel"),
            ["setupComplete"] = (false, "Setup is complete"),
            ["modelUnavailable"] = (false, "The {block} model is not available: {error}"),
            ["promptTooLong"] = (false, "Prompt configuration exceeds {limit} characters"),
            ["promptPlaceholders"] = (false, "The \u201c{part}\u201d template must keep {placeholders}, which the system fills in"),
            ["promptPartEmpty"] = (false, "The \u201c{part}\u201d part cannot be empty; reset it to follow its built-in text"),
            ["sourceNotInstalled"] = (false, "The {source} Source kind is not installed"),
            ["noLabels"] = (false, "This Source has no names to refresh"),
            ["nothingToSync"] = (false, "The {source} Source's part of the Policy has nothing to sync from, or the Source is off or waiting for setup"),
        };
}

/// <summary>Structured error thrown by the Engine and application services for invalid requests or missing state.</summary>
public sealed class UserError : Exception
{
    private static readonly Regex Placeholder = new(@"\{(\w+)\}", RegexOptions.Compiled);

    public string Code { get; }
    public bool Missing { get; }
    public IReadOnlyDictionary<string, string> Values { get; }

    public UserError(string code, IDictionary<string, string>? values = null) : base(MessageOf(code, values))
    {
        Code = code;
        Values = values is null ? new Dictionary<string, string>() : new Dictionary<string, string>(values);
        Missing = UserErrors.Table.TryGetValue(code, out var entry) && entry.Missing;
    }

    private static string MessageOf(string code, IDictionary<string, string>? values)
    {
        if (!UserErrors.Table.TryGetValue(code, out var entry)) return code;
        return Placeholder.Replace(entry.Template, match =>
        {
            var name = match.Groups[1].Value;
            return values is not null && values.TryGetValue(name, out var value) ? value : match.Value;
        });
    }
}

/// <summary>A reason code with template values; triggerId identifies the trigger in a batch it applies to.</summary>
public sealed class Reason
{
    public string Code { get; set; }
    public Dictionary<string, string>? Values { get; set; }
    public string? TriggerId { get; set; }

    public Reason(string code, Dictionary<string, string>? values = null, string? triggerId = null)
    {
        Code = code;
        Values = values;
        TriggerId = triggerId;
    }

    public Reason Clone() => new(Code, Values is null ? null : new Dictionary<string, string>(Values), TriggerId);
}

/// <summary>Structured reason codes and English templates shared by decisions, filtered triggers and assignments.</summary>
public static class Reasons
{
    private static readonly Regex Placeholder = new(@"\{(\w+)\}", RegexOptions.Compiled);

    public static readonly IReadOnlyDictionary<string, string> Templates = new Dictionary<string, string>
    {
        ["said"] = "{text}",
        ["timeout"] = "Assessment timed out",
        ["policyChanged"] = "Policy changed during assessment",
        ["noAdmissible"] = "No admissible trigger",
        ["startedTicket"] = "Already started ticket {ticket}",
        ["acceptedBefore"] = "Trigger {trigger} was accepted before",
        ["routed"] = "Routed to ticket {ticket}",
        ["explicitRouted"] = "Explicit request from an allowed sender routed by the orchestrator",
        ["humanStop"] = "Human asked to stop",
        ["legacyImport"] = "Imported from the pre-domain-model task record",
        ["forwarded"] = "Forwarded to the worker of the Ticket already on this Thread",
        ["senderNotMember"] = "The sender is not on the Source's list",
        ["retried"] = "Retried by a person",
        ["hostRestarted"] = "dsh-superagent restarted",
        ["stopUnknown"] = "Stop target is unknown or already ended",
        ["stopNotExplicit"] = "A stop needs an explicit request from a sender on the list",
        ["directionUnsettled"] = "Implementation intent or target direction is not established, or a product/design decision is still required",
        ["noRuleMatched"] = "No enabled admission rule matched",
        ["ignoredFromCard"] = "Ignored from its card, without a rule assessment",
        ["observed"] = "Observe mode: would accept ({text})",
    };

    public static Reason Said(string text) => new("said", new Dictionary<string, string> { ["text"] = text });

    public static string Text(IEnumerable<Reason>? reasons)
        => string.Join("; ", (reasons ?? Array.Empty<Reason>()).Select(Format));

    public static string Text(Reason? reason) => reason is null ? "" : Format(reason);

    private static string Format(Reason reason)
    {
        var template = Templates.TryGetValue(reason.Code, out var known) ? known : reason.Code;
        var text = Placeholder.Replace(template,
            match => reason.Values is not null && reason.Values.TryGetValue(match.Groups[1].Value, out var value) ? value : match.Value);
        return reason.TriggerId is { Length: > 0 } ? $"{reason.TriggerId}: {text}" : text;
    }
}

/// <summary>An outcome reason as either a literal string (assessor/person words) or a structured Reason.</summary>
public readonly struct ReasonSpec
{
    private readonly string? _text;
    private readonly Reason? _reason;

    private ReasonSpec(string? text, Reason? reason)
    {
        _text = text;
        _reason = reason;
    }

    public static ReasonSpec From(string text) => new(text, null);
    public static ReasonSpec From(Reason reason) => new(null, reason);
    public static implicit operator ReasonSpec(string text) => From(text);
    public static implicit operator ReasonSpec(Reason reason) => From(reason);

    public Reason ToReason() => _reason ?? Reasons.Said(_text ?? "");
    public string? AsText => _text;
}
