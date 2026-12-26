using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace RHarness.Core;

/// <summary>Read-only GitHub repository path access for assessments and workers.</summary>
public static class GithubReads
{
    /// <summary>Encodes a path segment like JavaScript encodeURIComponent.</summary>
    private static string EncodeUriComponent(string value)
    {
        var builder = new StringBuilder();
        foreach (var b in Encoding.UTF8.GetBytes(value))
        {
            var c = (char)b;
            if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c is '-' or '_' or '.' or '!' or '~' or '*' or '\'' or '(' or ')')
                builder.Append(c);
            else
                builder.Append('%').Append(b.ToString("X2", System.Globalization.CultureInfo.InvariantCulture));
        }
        return builder.ToString();
    }

    /// <summary>
    /// Reads a non-hidden file or directory listing from the repository's default branch via the GitHub API;
    /// hidden entries and node_modules are rejected.
    /// </summary>
    public static async Task<string> ReadRepositoryPathAsync(Commands commands, string path, string kind)
    {
        var parts = path.Split('/').Where(part => part.Length > 0 && part != ".").ToList();
        if (parts.Any(part => part == ".." || part.StartsWith(".", StringComparison.Ordinal) || part == "node_modules"))
            throw new InvalidOperationException("Only non-hidden repository source paths are available");
        var resource = "contents/" + string.Join("/", parts.Select(EncodeUriComponent));
        if (kind == "file") return await commands.ApiAsync(resource, "-H", "Accept: application/vnd.github.raw").ConfigureAwait(false);
        // GitHub returns an entry array for a directory and a single object for a file.
        var text = await commands.ApiAsync(resource).ConfigureAwait(false);
        JsonDocument document;
        try { document = JsonDocument.Parse(text); }
        catch (JsonException) { throw new InvalidOperationException($"{path} is not a directory"); }
        using (document)
        {
            if (document.RootElement.ValueKind != JsonValueKind.Array)
                throw new InvalidOperationException($"{path} is not a directory");
            var names = new List<string>();
            foreach (var entry in document.RootElement.EnumerateArray())
            {
                if (entry.ValueKind != JsonValueKind.Object || !entry.TryGetProperty("name", out var nameElement)
                    || nameElement.ValueKind != JsonValueKind.String)
                    throw new InvalidOperationException("GitHub returned an invalid directory entry");
                var name = nameElement.GetString()!;
                if (!name.StartsWith(".", StringComparison.Ordinal) && name != "node_modules") names.Add(name);
            }
            names.Sort(StringComparer.Ordinal);
            return string.Join("\n", names);
        }
    }
}

/// <summary>Validated arguments for MasterAssessor.Read (orchestrator_eval_read).</summary>
public sealed class EvalRead
{
    public string TriggerId { get; set; } = "";
    /// <summary>message | root | parent | thread | file | directory | image</summary>
    public string Resource { get; set; } = "";
    public string? Path { get; set; }
    public string? MessageId { get; set; }
    public string? Cursor { get; set; }
    public string? ImageId { get; set; }
    public int Offset { get; set; }
}

/// <summary>Per-evaluation state kept while an Eval runs: served reads cache, loaded thread context (or error), and any in-flight initial load.</summary>
public sealed class EvalReadsState
{
    public Dictionary<string, string> Snapshots { get; } = new();
    public Dictionary<string, (string Id, string Text)> Images { get; } = new();
    public Dictionary<string, string> Messages { get; } = new();
    public HashSet<string> Cursors { get; } = new();
    public AdmissionContextResult? Context { get; set; }
    public string? Error { get; set; }
    public object? LoadingToken { get; set; }
    public Task? Loading { get; set; }
}

/// <summary>Host dependencies used by MasterAssessor.</summary>
public sealed class AssessorHost
{
    public Engine Engine { get; init; } = null!;
    public Commands Commands { get; set; } = null!;
    public Machine Machine { get; init; } = null!;
    public Effects Effects { get; init; } = null!;
    public Func<Settings> Settings { get; init; } = () => new Settings();
    /// <summary>Whether processing is paused, which holds candidate deliveries.</summary>
    public Func<bool> Paused { get; init; } = () => false;
    /// <summary>Thread context reader for the trigger's Source, or null when the Source has none.</summary>
    public Func<Trigger, TriggerContext?> ThreadContext { get; init; } = _ => null;
    /// <summary>Delivers a candidate card to the main Session once per request ID, resolving after the Session receives it.</summary>
    public Func<string, string, IReadOnlyList<PanelImage>?, Task> Deliver { get; init; }
        = (_, _, _) => Task.CompletedTask;
    public Func<Candidate, Task<JsonObject>> CandidateCard { get; init; } = _ => Task.FromResult(new JsonObject());
}

/// <summary>
/// Implements the Engine Assessor port for proactive candidate evaluation in the main Session. Relays each
/// evaluation's candidate card to the main Session through the durable assessment effect, serves bounded TriggerContext
/// and repository reads while the evaluation runs, and converts the main Session's assessment into an AssessmentOutcome
/// for Engine.Decide.
/// </summary>
public sealed class MasterAssessor : IAssessor
{
    public const string Finished = "This assessment has finished: it was decided, timed out or restarted";
    public const string ExplicitMessage = "This is an explicit request, which is routed instead of assessed: use orchestrator_route with its trigger_id and kind accept, attach, stop or ignore";
    public const string NoContext = "This Source gives no Thread context; assess the Trigger's own text and the batch.";
    private const int TriggerChars = 4000, NearChars = 1200, WindowChars = 400, StubChars = 50;

    private readonly AssessorHost _host;
    private readonly Dictionary<string, EvalReadsState> _evals = new();
    private readonly object _gate = new();
    private readonly CancellationTokenSource _controller = new();

    public MasterAssessor(AssessorHost host)
    {
        _host = host;
        // Start the evaluation deadline only after the main Session receives the candidate card.
        host.Effects.Handle("assessment", new EffectHandler
        {
            Run = async (payload, evalId) =>
            {
                var triggerId = payload["triggerId"]?.GetValue<string>() ?? "";
                var candidate = _host.Engine.Candidate(triggerId);
                if (candidate is null || candidate.EvalId != evalId) return;
                var card = await _host.CandidateCard(candidate).ConfigureAwait(false);
                var message = new JsonObject { ["kind"] = "candidate" };
                foreach (var pair in card) message[pair.Key] = pair.Value?.DeepClone();
                await _host.Deliver($"candidate:{evalId}", StoreJson.Serialize(message), PanelImages.ImagesOf(candidate.Triggers)).ConfigureAwait(false);
                _host.Engine.CandidateDelivered(evalId);
            },
            Limit = () => host.Paused() ? 0 : 4,
        });
    }

    /// <summary>Enqueues an assessment effect to deliver the candidate's card to the main Session.</summary>
    public void Request(Candidate candidate)
        => _host.Effects.Enqueue("assessment", candidate.EvalId, new { triggerId = candidate.Triggers[0].Id });

    /// <summary>Drop an Eval's context and reads once it finishes; any running load for it discards its result.</summary>
    public void Release(string evalId)
    {
        lock (_gate) _evals.Remove(evalId);
    }

    /// <summary>Aborts any in-flight thread context or repository read commands when the runtime stops.</summary>
    public void Stop() => _controller.Cancel();

    private bool Live(string evalId, Trigger trigger)
        => _host.Engine.Candidate(trigger.Id)?.EvalId == evalId;

    private (Candidate Candidate, Trigger Trigger) EvalFor(string triggerId)
    {
        var candidate = _host.Engine.Candidate(triggerId);
        if (candidate is null)
            throw new InvalidOperationException("No assessment is in progress for this trigger; it was already decided, timed out, or never reached assessment");
        if (candidate.Strength == Strength.Explicit) throw new InvalidOperationException(ExplicitMessage);
        var trigger = candidate.Triggers.First(item => item.Id == triggerId);
        return (candidate, trigger);
    }

    private EvalReadsState Reads(string evalId, Trigger trigger)
    {
        lock (_gate)
        {
            if (_evals.TryGetValue(evalId, out var existing)) return existing;
            // Reject reads after the evaluation ends so completed evaluations do not retain cached state.
            if (!Live(evalId, trigger)) throw new InvalidOperationException(Finished);
            var context = _host.ThreadContext(trigger);
            var reads = new EvalReadsState();
            reads.Messages[context?.MessageId ?? ""] = trigger.Text;
            _evals[evalId] = reads;
            ImageReferences(context, trigger, trigger.Text, context?.MessageId ?? "", reads);
            return reads;
        }
    }

    private static List<JsonObject> ImageReferences(TriggerContext? context, Trigger trigger, string text, string messageId, EvalReadsState cache)
    {
        var references = new List<JsonObject>();
        foreach (var imageKey in context?.Images(text) ?? new List<string>())
        {
            var imageId = $"{messageId}/{imageKey}";
            cache.Images[imageId] = (messageId, text);
            references.Add(new JsonObject
            {
                ["message_id"] = messageId,
                ["image_key"] = imageKey,
                ["read"] = new JsonObject
                {
                    ["trigger_id"] = trigger.Id,
                    ["resource"] = "image",
                    ["image_id"] = imageId,
                },
            });
        }
        return references;
    }

    /// <summary>Loads and caches the initial bounded thread window once per evaluation (including after a host restart).</summary>
    private async Task SeedAsync(string evalId, Trigger trigger, CancellationToken caller)
    {
        caller.ThrowIfCancellationRequested();
        var reads = Reads(evalId, trigger);
        if (reads.Context is not null || reads.Error is not null) return;
        var thread = _host.ThreadContext(trigger);
        if (thread is null)
        {
            reads.Error = NoContext;
            return;
        }
        Task? loading;
        var token = new object();
        lock (_gate)
        {
            if (reads.Loading is null)
            {
                // Guard against concurrent completion or replacement while async context loading is running.
                bool Current() => _evals.TryGetValue(evalId, out var state) && ReferenceEquals(state.LoadingToken, token);
                reads.LoadingToken = token;
                reads.Loading = Task.Run(async () =>
                {
                    try
                    {
                        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(_controller.Token, caller);
                        timeout.CancelAfter(_host.Machine.AdmissionContextTimeoutMs);
                        var commands = _host.Commands.WithSignal(timeout.Token);
                        var context = await AdmissionContexts.ReadAsync(thread, commands, _host.Machine.AdmissionContextMaxPages).ConfigureAwait(false);
                        if (!Current()) return;
                        reads.Context = context;
                        // Allow pagination to continue from the end of the initial window.
                        if (context.Next is not null) reads.Cursors.Add(context.Next);
                        foreach (var message in context.Messages.Where(message => !message.Deleted))
                        {
                            reads.Messages[message.Id] = message.Text;
                            ImageReferences(thread, trigger, message.Text, message.Id, reads);
                        }
                    }
                    catch (Exception error)
                    {
                        if (caller.IsCancellationRequested) return;
                        if (Current())
                        {
                            var text = error.Message;
                            if (text.Length > 300) text = text[..300];
                            reads.Error = $"Thread context unavailable: {text}. Use orchestrator_eval_read before deciding based on missing context.";
                        }
                    }
                    finally
                    {
                        lock (_gate)
                        {
                            if (Current())
                            {
                                reads.LoadingToken = null;
                                reads.Loading = null;
                            }
                        }
                    }
                });
            }
            loading = reads.Loading;
        }
        if (loading is not null) await loading.ConfigureAwait(false);
        caller.ThrowIfCancellationRequested();
        if (!Live(evalId, trigger)) throw new InvalidOperationException(Finished);
    }

    private static JsonObject Cut(string text, int limit)
    {
        if (text.Length <= limit) return new JsonObject { ["text"] = text };
        return new JsonObject
        {
            ["text"] = text[..limit] + "…",
            ["chars"] = text.Length,
        };
    }

    private static void AddImageIds(JsonObject target, TriggerContext? source, string id, string text)
    {
        var keys = source?.Images(text) ?? new List<string>();
        if (keys.Count == 0) return;
        target["images"] = new JsonArray(keys.Select(key => (JsonNode?)$"{id}/{key}").ToArray());
    }

    /// <summary>
    /// Returns the orchestrator_eval payload: the trigger's text once, batch peers, related tickets on the thread,
    /// the Policy version its Eval was built from, and the initial thread window.
    /// </summary>
    public async Task<JsonObject> ContextAsync(string triggerId, CancellationToken signal = default)
    {
        var (candidate, trigger) = EvalFor(triggerId);
        await SeedAsync(candidate.EvalId, trigger, signal).ConfigureAwait(false);
        EvalReadsState? state;
        lock (_gate) state = _evals.TryGetValue(candidate.EvalId, out var found) ? found : null;
        var context = state?.Context;
        var error = state?.Error;
        var source = _host.ThreadContext(trigger);
        var settings = _host.Settings();
        var result = new JsonObject
        {
            ["trigger_id"] = trigger.Id,
            ["strength"] = candidate.Strength == Strength.Explicit ? "explicit" : "inferred",
            ["mode"] = settings.Eval.Mode,
        };
        var sourceInfo = new JsonObject
        {
            ["kind"] = trigger.Source,
            ["actor"] = trigger.Actor.Id,
            ["thread"] = Model.ThreadKey(trigger.Threads[0]),
        };
        if (!string.IsNullOrEmpty(trigger.Url)) sourceInfo["url"] = trigger.Url;
        result["source"] = sourceInfo;
        foreach (var pair in Cut(trigger.Text, TriggerChars)) result[pair.Key] = pair.Value?.DeepClone();
        AddImageIds(result, source, source?.MessageId ?? "", trigger.Text);
        var others = candidate.Triggers.Where(item => item.Id != trigger.Id).ToList();
        if (others.Count > 0)
        {
            var batch = new JsonArray();
            foreach (var item in others)
            {
                var text = Cut(item.Text, WindowChars);
                var entry = new JsonObject
                {
                    ["trigger_id"] = item.Id,
                    ["actor"] = item.Actor.Id,
                    ["at"] = item.At,
                };
                foreach (var pair in text) entry[pair.Key] = pair.Value?.DeepClone();
                if (text.ContainsKey("chars")) entry["read"] = $"trigger/{item.Id}";
                batch.Add(entry);
            }
            result["batch"] = batch;
        }
        // The rules are in the main Session's Policy section, which names the version the candidate's Eval was built from.
        foreach (var pair in Cards.RelatedTickets(candidate.Tickets)) result[pair.Key] = pair.Value?.DeepClone();
        result["policy_version"] = candidate.PolicyVersion;
        result["thread"] = ThreadContextPayload(context, error, source, trigger);
        return result;
    }

    private static JsonObject ThreadContextPayload(AdmissionContextResult? context, string? error, TriggerContext? source, Trigger trigger)
    {
        if (context is null)
        {
            return new JsonObject
            {
                ["error"] = error ?? "Call orchestrator_eval to load initial context",
                ["complete"] = false,
            };
        }
        var shown = new HashSet<string>(context.Window.Entries.Select(entry => entry.Message.Id));
        var at = -1;
        for (var index = 0; index < context.Messages.Count; index++)
        {
            if (context.Messages[index].Id == source?.MessageId)
            {
                at = index;
                break;
            }
        }
        var messages = new JsonArray();
        for (var index = 0; index < context.Messages.Count; index++)
        {
            var message = context.Messages[index];
            var author = new JsonObject
            {
                ["id"] = message.Id,
                ["from"] = message.From,
            };
            if (message.Bot) author["bot"] = true;
            if (message.Deleted)
            {
                author["deleted"] = true;
                messages.Add(author);
                continue;
            }
            if (!shown.Contains(message.Id))
            {
                author["preview"] = Cards.Preview(message.Text, StubChars);
                messages.Add(author);
                continue;
            }
            // The trigger's own text is already included once at the top level.
            if (index == at)
            {
                author["at"] = message.At;
                author["trigger"] = true;
                messages.Add(author);
                continue;
            }
            var near = at >= 0 && Math.Abs(index - at) <= 2;
            author["at"] = message.At;
            foreach (var pair in Cut(message.Text, near ? NearChars : WindowChars)) author[pair.Key] = pair.Value?.DeepClone();
            AddImageIds(author, source, message.Id, message.Text);
            messages.Add(author);
        }
        var thread = new JsonObject
        {
            ["complete"] = context.Complete,
            ["loaded_messages"] = context.Messages.Count,
            ["source_found"] = context.Window.SourceFound,
        };
        if (context.Next is not null) thread["next_cursor"] = context.Next;
        thread["messages"] = messages;
        return thread;
    }

    /// <summary>
    /// Serves bounded paginated text or image attachments from the evaluation's thread context or repository for
    /// orchestrator_eval_read; agent is the main Session, which receives images as attachments.
    /// </summary>
    public async Task<object?> ReadAsync(object? agent, EvalRead read, CancellationToken signal = default)
    {
        var (candidate, trigger) = EvalFor(read.TriggerId);
        await SeedAsync(candidate.EvalId, trigger, signal).ConfigureAwait(false);
        var cache = Reads(candidate.EvalId, trigger);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(_controller.Token, signal);
        var commands = _host.Commands.WithSignal(linked.Token);
        if (read.Resource == "image")
        {
            if (read.Offset != 0) throw new InvalidOperationException("Images are not paginated; use offset 0");
            if (read.ImageId is null || !cache.Images.TryGetValue(read.ImageId, out var image))
                throw new InvalidOperationException("Unknown image reference. Read the source/root/thread for this trigger first and copy its image read arguments.");
            var source = _host.ThreadContext(trigger) ?? throw new InvalidOperationException(NoContext);
            var slash = read.ImageId.IndexOf('/');
            var key = slash >= 0 ? read.ImageId[(slash + 1)..] : read.ImageId;
            return await source.Image(agent, commands, new ContextMessageRef { Id = image.Id, Text = image.Text }, key,
                _host.Machine.StateDir, linked.Token).ConfigureAwait(false);
        }
        var cacheKey = StoreJson.Serialize(new object?[] { read.Resource, read.Path, read.Cursor, read.MessageId });
        if (read.Offset > 0)
        {
            if (!cache.Snapshots.TryGetValue(cacheKey, out var cached))
                throw new InvalidOperationException("Read this resource at offset 0 first");
            return Cards.TextPage(read.Resource, cached, read.Offset, 4000);
        }
        string body;
        var threadSource = _host.ThreadContext(trigger);
        if (read.Resource == "message")
        {
            var id = read.MessageId ?? threadSource?.MessageId ?? "";
            if (!cache.Messages.TryGetValue(id, out var message))
                throw new InvalidOperationException("Unknown message reference. Use resource=root/parent or read the thread first; copy a returned message read call.");
            body = message;
        }
        else if (read.Resource is "thread" or "root" or "parent")
        {
            if (threadSource is null) throw new InvalidOperationException(NoContext);
            if (read.Cursor is not null && !cache.Cursors.Contains(read.Cursor))
                throw new InvalidOperationException("Unknown thread cursor. First call {resource:\"thread\"}; then copy the returned next_read exactly.");
            var result = await threadSource.Read(commands, read.Resource, read.Cursor).ConfigureAwait(false);
            var references = new JsonArray();
            foreach (var message in result.Messages.Where(message => !message.Deleted))
            {
                cache.Messages[message.Id] = message.Text;
                foreach (var reference in ImageReferences(threadSource, trigger, message.Text, message.Id, cache))
                    references.Add(reference);
            }
            if (result.Next is not null) cache.Cursors.Add(result.Next);
            var payload = new JsonObject
            {
                ["images"] = references,
                ["next_read"] = result.Next is null
                    ? null
                    : new JsonObject { ["trigger_id"] = trigger.Id, ["resource"] = "thread", ["cursor"] = result.Next },
            };
            foreach (var pair in result.Body) payload[pair.Key] = pair.Value?.DeepClone();
            body = StoreJson.Serialize(payload);
        }
        else
        {
            body = await GithubReads.ReadRepositoryPathAsync(commands, read.Path ?? "", read.Resource == "directory" ? "directory" : "file").ConfigureAwait(false);
        }
        cache.Snapshots[cacheKey] = body;
        return Cards.TextPage(read.Resource, body, read.Offset, 4000);
    }

    /// <summary>Converts the assessment into an outcome under current settings and passes it to Engine.Decide for policy verification.</summary>
    public JsonObject Decide(string triggerId, Assessment result, CancellationToken signal = default)
    {
        var (candidate, _) = EvalFor(triggerId);
        signal.ThrowIfCancellationRequested();
        var outcome = PolicyRules.AssessmentOutcomeOf(result, _host.Settings(), candidate.Strength);
        if (outcome.Kind == "accept" && outcome.Acknowledgement is not null)
            outcome.Acknowledgement = TextUtil.CheckedImText(outcome.Acknowledgement);
        var decision = _host.Engine.Decide(triggerId, new Outcome
        {
            Kind = outcome.Kind,
            Reason = outcome.Reason,
            Audit = outcome.Audit,
            Title = outcome.Title,
            Scope = outcome.Scope,
            Acknowledgement = outcome.Acknowledgement,
            Rules = outcome.Rules,
            Name = outcome.Name,
            Note = outcome.Note,
            TicketId = outcome.TicketId,
            EvalId = candidate.EvalId,
        });
        var response = new JsonObject { ["state"] = decision.Kind };
        if (!string.IsNullOrEmpty(decision.TicketId)) response["ticket_id"] = decision.TicketId;
        response["reason"] = Reasons.Text(decision.Reason);
        return response;
    }
}
