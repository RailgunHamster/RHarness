using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace RHarness.Core;

public sealed class GithubUser
{
    public string Login { get; set; } = "";
    public string? Type { get; set; }
}

/// <summary>A GitHub comment or review; a review carries <c>state</c> and <c>commit_id</c>, and an inline review comment its file, line, diff hunk and thread root.</summary>
public class GithubComment
{
    public long Id { get; set; }
    public string? Body { get; set; }
    public GithubUser User { get; set; } = new();
    public string? HtmlUrl { get; set; }
    public string? CreatedAt { get; set; }
    public string? UpdatedAt { get; set; }
    public string? SubmittedAt { get; set; }
    public string? State { get; set; }
    public string? CommitId { get; set; }
    public string? Path { get; set; }
    public long? Line { get; set; }
    public long? OriginalLine { get; set; }
    public string? DiffHunk { get; set; }
    public long? InReplyToId { get; set; }
}

public sealed class GithubIssue : GithubComment
{
    public long Number { get; set; }
    public string Title { get; set; } = "";
    public bool HasPullRequest { get; set; }
}

public sealed class GithubPullRef
{
    public long Number { get; set; }
    public bool IsPr { get; set; }
    public string? Url { get; set; }
    public string? PrAuthor { get; set; }
}

public sealed class GithubAddressResult
{
    public long Number { get; set; }
    public bool Pr { get; set; }
    public long? Discussion { get; set; }
}

public sealed class CiCheck
{
    public string Name { get; set; } = "";
    public string Status { get; set; } = "";
    public string? Conclusion { get; set; }
}

public sealed class CiStatus
{
    public string Context { get; set; } = "";
    public string State { get; set; } = "";
}

public sealed class CiSnapshot
{
    public string Head { get; set; } = "";
    public List<CiCheck> Checks { get; set; } = new();
    public List<CiStatus> Statuses { get; set; } = new();

    public JsonObject ToJson() => new()
    {
        ["head"] = Head,
        ["checks"] = new JsonArray(Checks.Select(check => (JsonNode?)new JsonObject
        {
            ["name"] = check.Name,
            ["status"] = check.Status,
            ["conclusion"] = check.Conclusion,
        }).ToArray()),
        ["statuses"] = new JsonArray(Statuses.Select(status => (JsonNode?)new JsonObject
        {
            ["context"] = status.Context,
            ["state"] = status.State,
        }).ToArray()),
    };
}

/// <summary>Normalizes GitHub issues, pull requests, comments, reviews, CI transitions and read-only context for the domain.</summary>
public static class GithubSource
{
    public const string Source = "github";
    public const string ResourceHelp =
        "Use github/issues/<number>, github/pulls/<number>, or append /comments/<page>, /reviews/<page>, /thread/<comment-id> or /checks; or github/commits/<sha>/checks";

    private static readonly HashSet<string> Failing = new()
    {
        "failure", "timed_out", "cancelled", "action_required", "startup_failure", "error",
    };

    private static readonly Regex AddressPattern = new(
        @"^https://(?:api\.github\.com/repos|github\.com)/([^/]+/[^/]+)/(issues|pulls?)/(\d+)/?(?:#discussion_r(\d+)|#[\w-]*)?$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex BotLogin = new(@"\[bot\]$", RegexOptions.CultureInvariant);
    private static readonly Regex CommitResource = new(@"^github/commits/([0-9a-f]{7,40})/checks$", RegexOptions.CultureInvariant);
    private static readonly Regex ResourcePattern = new(@"^github/(issues|pulls)/([1-9]\d*)(?:/(comments|reviews|checks|thread)(?:/([1-9]\d*))?)?$", RegexOptions.CultureInvariant);

    private static string? Text(JsonNode? node)
        => node is JsonValue value && value.GetValueKind() == JsonValueKind.String ? value.GetValue<string>() : null;

    private static long? LongOf(JsonNode? node)
    {
        if (node is null || node.GetValueKind() != JsonValueKind.Number) return null;
        return long.TryParse(node.ToJsonString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;
    }

    private static bool? BoolOf(JsonNode? node)
        => node is JsonValue value && value.GetValueKind() is JsonValueKind.True or JsonValueKind.False ? value.GetValue<bool>() : null;

    private static GithubUser UserOf(JsonNode? node)
    {
        if (node is not JsonObject obj) return new GithubUser { Login = "ghost", Type = "User" };
        return new GithubUser { Login = Text(obj["login"]) ?? "", Type = Text(obj["type"]) };
    }

    public static GithubComment ParseComment(JsonNode? node)
    {
        if (node is not JsonObject obj) throw new FormatException("comment must be an object");
        return new GithubComment
        {
            Id = LongOf(obj["id"]) ?? throw new FormatException("comment id is required"),
            Body = Text(obj["body"]),
            User = UserOf(obj["user"]),
            HtmlUrl = Text(obj["html_url"]),
            CreatedAt = Text(obj["created_at"]),
            UpdatedAt = Text(obj["updated_at"]),
            SubmittedAt = Text(obj["submitted_at"]),
            State = Text(obj["state"]),
            CommitId = Text(obj["commit_id"]),
            Path = Text(obj["path"]),
            Line = LongOf(obj["line"]),
            OriginalLine = LongOf(obj["original_line"]),
            DiffHunk = Text(obj["diff_hunk"]),
            InReplyToId = LongOf(obj["in_reply_to_id"]),
        };
    }

    public static GithubIssue ParseIssue(JsonNode? node)
    {
        var comment = ParseComment(node);
        var obj = (JsonObject)node!;
        return new GithubIssue
        {
            Id = comment.Id,
            Body = comment.Body,
            User = comment.User,
            HtmlUrl = Text(obj["html_url"]) ?? "",
            CreatedAt = Text(obj["created_at"]),
            UpdatedAt = comment.UpdatedAt,
            SubmittedAt = comment.SubmittedAt,
            State = Text(obj["state"]) ?? "",
            CommitId = comment.CommitId,
            // issue state is the required field for an Issue (GitHub returns open/closed)

            Path = comment.Path,
            Line = comment.Line,
            OriginalLine = comment.OriginalLine,
            DiffHunk = comment.DiffHunk,
            InReplyToId = comment.InReplyToId,
            Number = LongOf(obj["number"]) ?? throw new FormatException("issue number is required"),
            Title = Text(obj["title"]) ?? "",
            HasPullRequest = obj["pull_request"] is JsonObject,
        };
    }

    /// <summary>GitHub reply address: issue/PR conversation, or a review thread when <c>url</c> points at a discussion comment.</summary>
    public static ChannelRef Channel(long number, string? url = null)
    {
        var address = new Dictionary<string, string> { ["number"] = number.ToString(CultureInfo.InvariantCulture) };
        if (!string.IsNullOrEmpty(url)) address["url"] = url!;
        return new ChannelRef { Source = Source, Thread = $"github:{number}", Address = address };
    }

    public static string PageUrl(string repository, long number, bool pr = false)
        => $"https://github.com/{repository}/{(pr ? "pull" : "issues")}/{number}";

    /// <summary>Parses a web or API URL for an Issue, PR, or review comment in <c>repository</c>; null for other URLs or repositories.</summary>
    public static GithubAddressResult? Address(string url, string repository)
    {
        var match = AddressPattern.Match(url);
        if (!match.Success || !TextUtil.SameName(match.Groups[1].Value, repository)) return null;
        var result = new GithubAddressResult
        {
            Number = long.Parse(match.Groups[3].Value, CultureInfo.InvariantCulture),
            Pr = match.Groups[2].Value.ToLowerInvariant() != "issues",
        };
        if (match.Groups[4].Success) result.Discussion = long.Parse(match.Groups[4].Value, CultureInfo.InvariantCulture);
        return result;
    }

    /// <summary>True when GitHub reports the account as a regular user rather than a bot or GitHub App.</summary>
    public static bool IsHumanLogin(GithubUser user)
        => !BotLogin.IsMatch(user.Login) && (string.IsNullOrEmpty(user.Type) || user.Type == "User");

    /// <summary>Formats an inline review comment's file:line and the trailing lines of its diff hunk, which GitHub ends at the commented line.</summary>
    public static string ReviewPlace(GithubComment comment)
    {
        var line = comment.Line ?? comment.OriginalLine;
        var hunk = string.Join("\n", (comment.DiffHunk ?? "").Split('\n').TakeLast(3));
        var place = $"{comment.Path}{(line is not null ? $":{line}" : "")}";
        return string.Join("\n", new[] { place, hunk }.Where(part => !string.IsNullOrEmpty(part)));
    }

    public static string CommentText(GithubComment comment, string kind)
    {
        var decided = kind == "review" && !string.IsNullOrEmpty(comment.State) && comment.State != "COMMENTED";
        var decision = decided ? $"{comment.State} review of commit {comment.CommitId ?? "unknown"}" : "";
        var place = kind == "inline" && !string.IsNullOrEmpty(comment.Path) ? ReviewPlace(comment) : "";
        return string.Join("\n\n", new[] { decision, place, comment.Body ?? "" }.Where(part => part.Length > 0));
    }

    public static bool Mentions(string text, string login)
        => Regex.IsMatch(text, $@"(?:^|[^a-zA-Z0-9_@])@{TextUtil.EscapeRegExp(login)}(?![a-zA-Z0-9_-])",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static (ActorRef Actor, bool Human) Author(GithubUser user, string agent)
        => (new ActorRef(Source, user.Login), IsHumanLogin(user) && !TextUtil.SameName(user.Login, agent));

    /// <summary>Builds a trigger for a comment or review; text is empty for a bodyless comment or a COMMENTED review without a body.</summary>
    public static Trigger CommentTrigger(GithubComment comment, GithubPullRef pull, string kind, string agent)
    {
        var at = comment.UpdatedAt ?? comment.SubmittedAt ?? comment.CreatedAt ?? JsDate.ToIso(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        var version = comment.UpdatedAt ?? comment.SubmittedAt ?? "";
        var id = Ids.Key("github-comment", comment.HtmlUrl ?? $"github:{pull.Number}", comment.Id.ToString(CultureInfo.InvariantCulture), version);
        var (actor, human) = Author(comment.User, agent);
        var meta = new JsonObject
        {
            ["number"] = pull.Number,
            ["isPr"] = pull.IsPr,
            ["commentId"] = comment.Id,
            ["kind"] = kind,
        };
        if (!string.IsNullOrEmpty(pull.PrAuthor)) meta["prAuthor"] = pull.PrAuthor;
        if (!string.IsNullOrEmpty(comment.Path))
        {
            meta["path"] = comment.Path;
            meta["line"] = comment.Line ?? comment.OriginalLine;
        }
        if (comment.InReplyToId is not null) meta["inReplyTo"] = comment.InReplyToId.Value;
        var url = comment.HtmlUrl ?? pull.Url;
        return new Trigger
        {
            Id = id,
            Source = Source,
            Threads = new List<ThreadRef> { new(Source, pull.Number.ToString(CultureInfo.InvariantCulture)) },
            Actor = actor,
            Human = human,
            Addressed = Mentions(comment.Body ?? "", agent) ? "mention" : null,
            At = at,
            Text = CommentText(comment, kind),
            Channel = Channel(pull.Number, comment.HtmlUrl),
            Url = string.IsNullOrEmpty(url) ? null : url,
            Meta = meta,
        };
    }

    /// <summary>Builds the trigger for a newly opened Issue's title and body.</summary>
    public static Trigger IssueTrigger(GithubIssue issue, string agent)
    {
        var body = issue.Body ?? "";
        var (actor, human) = Author(issue.User, agent);
        return new Trigger
        {
            Id = Ids.Key("github-issue", issue.Number.ToString(CultureInfo.InvariantCulture)),
            Source = Source,
            Threads = new List<ThreadRef> { new(Source, issue.Number.ToString(CultureInfo.InvariantCulture)) },
            Actor = actor,
            Human = human,
            Addressed = Mentions(body, agent) ? "mention" : null,
            At = issue.CreatedAt ?? "",
            Text = $"{issue.Title}\n\n{body}",
            Channel = Channel(issue.Number, issue.HtmlUrl),
            Url = issue.HtmlUrl,
            Meta = new JsonObject { ["number"] = issue.Number, ["isPr"] = false, ["kind"] = "issue" },
        };
    }

    /// <summary>Builds the trigger for a newly opened PR's title and description.</summary>
    public static Trigger PullTrigger(GithubIssue pull, string agent)
    {
        var trigger = IssueTrigger(pull, agent);
        trigger.Meta = new JsonObject
        {
            ["number"] = pull.Number,
            ["isPr"] = true,
            ["prAuthor"] = pull.User.Login,
            ["kind"] = "pull",
        };
        return trigger;
    }

    /// <summary>Builds a trigger for a default-branch CI transition; default-branch CI has no person to reply to, so it has no channel.</summary>
    public static Trigger BranchCiTrigger(string branch, string sha, long revision, string summary, string url)
        => new()
        {
            Id = Ids.Key("github-ci", $"branch:{branch}", revision.ToString(CultureInfo.InvariantCulture)),
            Source = Source,
            Threads = new List<ThreadRef> { new(Source, $"ci:{branch}") },
            Actor = new ActorRef(Source, ""),
            Human = false,
            At = JsDate.ToIso(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()),
            Text = summary,
            Url = url,
            Meta = new JsonObject { ["ci"] = true, ["branch"] = branch, ["sha"] = sha, ["revision"] = revision },
        };

    public static Trigger CiTrigger(long number, string htmlUrl, string prAuthor, long revision, string summary)
        => new()
        {
            Id = Ids.Key("github-ci", number.ToString(CultureInfo.InvariantCulture), revision.ToString(CultureInfo.InvariantCulture)),
            Source = Source,
            Threads = new List<ThreadRef> { new(Source, number.ToString(CultureInfo.InvariantCulture)) },
            Actor = new ActorRef(Source, ""),
            Human = false,
            At = JsDate.ToIso(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()),
            Text = summary,
            Channel = Channel(number),
            Url = htmlUrl,
            Meta = new JsonObject { ["number"] = number, ["isPr"] = true, ["prAuthor"] = prAuthor, ["ci"] = true, ["revision"] = revision },
        };

    public static (int Failed, int Running) CiCounts(CiSnapshot snapshot)
    {
        var statuses = snapshot.Statuses;
        return (
            snapshot.Checks.Count(check => Failing.Contains(check.Conclusion ?? "")) + statuses.Count(status => Failing.Contains(status.State)),
            snapshot.Checks.Count(check => check.Status != "completed") + statuses.Count(status => status.State == "pending"));
    }

    public static string CiSummary(CiSnapshot snapshot, string where, string read)
    {
        var results = snapshot.Checks.Select(check => (Name: check.Name, Failed: Failing.Contains(check.Conclusion ?? ""), Running: check.Status != "completed"))
            .Concat(snapshot.Statuses.Select(status => (Name: status.Context, Failed: Failing.Contains(status.State), Running: status.State == "pending")))
            .ToList();
        var failed = results.Where(result => result.Failed).Select(result => result.Name).ToList();
        var running = results.Where(result => result.Running).Select(result => result.Name).ToList();
        string Names(List<string> list) => string.Join(", ", list.Take(5)) + (list.Count > 5 ? $", and {list.Count - 5} more" : "");
        var head = snapshot.Head[..Math.Min(7, snapshot.Head.Length)];
        var at = $"on {where} at {head}";
        var still = running.Count > 0 ? $"; {running.Count} still running" : "";
        var line = failed.Count > 0
            ? $"CI failed {failed.Count}/{results.Count} {at}: {Names(failed)}{still}"
            : running.Count > 0
                ? $"CI running {running.Count}/{results.Count} {at}: {Names(running)}"
                : $"CI passed {results.Count}/{results.Count} {at}";
        return $"{line}\nRead {read} for every check.";
    }

    public static List<string> CiFailures(CiSnapshot snapshot)
    {
        var names = snapshot.Checks.Where(check => Failing.Contains(check.Conclusion ?? "")).Select(check => check.Name)
            .Concat(snapshot.Statuses.Where(status => Failing.Contains(status.State)).Select(status => status.Context))
            .ToList();
        names.Sort(StringComparer.Ordinal);
        return names;
    }

    /// <summary>The CI fact published on a Thread: failed count, running count, or passed.</summary>
    public static JsonObject CiFact((int Failed, int Running) counts)
    {
        if (counts.Failed > 0)
            return new JsonObject
            {
                ["label"] = new JsonObject { ["zh"] = "CI 失败", ["en"] = "CI failed" },
                ["value"] = counts.Failed.ToString(CultureInfo.InvariantCulture),
                ["problem"] = true,
            };
        if (counts.Running > 0)
            return new JsonObject
            {
                ["label"] = new JsonObject { ["zh"] = "CI 进行中", ["en"] = "CI running" },
                ["value"] = counts.Running.ToString(CultureInfo.InvariantCulture),
            };
        return new JsonObject
        {
            ["label"] = "CI",
            ["value"] = new JsonObject { ["zh"] = "通过", ["en"] = "passed" },
        };
    }

    private static JsonNode Parse(string text)
    {
        try { return JsonNode.Parse(text) ?? new JsonObject(); }
        catch (JsonException error) { throw new InvalidOperationException($"Invalid GitHub API output: {error.Message}"); }
    }

    private static JsonArray PagesOf(JsonNode root)
    {
        var result = new JsonArray();
        if (root is JsonArray array)
        {
            foreach (var item in array)
            {
                if (item is JsonArray page)
                    foreach (var entry in page) result.Add(entry?.DeepClone());
                else
                    result.Add(item?.DeepClone());
            }
            return result;
        }
        return result;
    }

    /// <summary>Reads check runs and commit statuses for a commit without emitting a trigger.</summary>
    public static async Task<CiSnapshot> PullChecksAsync(Commands commands, string head)
    {
        var checkPages = Parse(await commands.ApiAsync($"commits/{head}/check-runs?per_page=100", "--paginate", "--slurp").ConfigureAwait(false));
        var checks = new List<CiCheck>();
        foreach (var page in PagesOf(checkPages))
        {
            if (page is not JsonObject pageObject || pageObject["check_runs"] is not JsonArray runs) continue;
            foreach (var run in runs)
            {
                if (run is not JsonObject item) continue;
                checks.Add(new CiCheck
                {
                    Name = Text(item["name"]) ?? "",
                    Status = Text(item["status"]) ?? "",
                    Conclusion = Text(item["conclusion"]),
                });
            }
        }
        var statusRoot = Parse(await commands.PagesRawAsync($"commits/{head}/statuses?per_page=100").ConfigureAwait(false));
        var latest = new Dictionary<string, string>();
        foreach (var entry in PagesOf(statusRoot))
        {
            if (entry is not JsonObject status) continue;
            var context = Text(status["context"]);
            var state = Text(status["state"]);
            if (context is null || state is null || latest.ContainsKey(context)) continue;
            latest[context] = state;
        }
        var sortedChecks = checks.OrderBy(check => StoreJson.Serialize(new JsonObject
        {
            ["name"] = check.Name,
            ["status"] = check.Status,
            ["conclusion"] = check.Conclusion,
        }), StringComparer.Ordinal).ToList();
        var sortedStatuses = latest.OrderBy(pair => pair.Key, StringComparer.Ordinal)
            .Select(pair => new CiStatus { Context = pair.Key, State = pair.Value }).ToList();
        return new CiSnapshot { Head = head, Checks = sortedChecks, Statuses = sortedStatuses };
    }

    private static JsonObject MessageJson(ContextMessage message)
    {
        var json = new JsonObject
        {
            ["id"] = message.Id,
            ["from"] = message.From,
            ["at"] = message.At,
            ["text"] = message.Text,
        };
        if (message.Bot) json["bot"] = true;
        if (!string.IsNullOrEmpty(message.Url)) json["url"] = message.Url;
        if (!string.IsNullOrEmpty(message.Path))
        {
            json["path"] = message.Path;
            if (message.Line is not null) json["line"] = message.Line.Value;
        }
        if (!string.IsNullOrEmpty(message.ReplyTo)) json["reply_to"] = message.ReplyTo;
        return json;
    }

    /// <summary>Formats a GitHub comment, review, or issue as a model-facing ContextMessage, marking bots because bot messages never authorize work.</summary>
    private static ContextMessage GithubMessage(GithubComment item, string text, string id)
        => new()
        {
            Id = id,
            From = item.User.Login,
            At = item.CreatedAt ?? item.SubmittedAt ?? "",
            Text = text,
            Bot = !IsHumanLogin(item.User),
            Url = item.HtmlUrl,
            Path = item.Path,
            Line = item.Path is null ? null : (int?)item.Line ?? (int?)item.OriginalLine,
        };

    private static string ReviewText(GithubComment review)
        => string.Join("\n\n", new[] { review.State is not null && review.State != "COMMENTED" ? review.State : "", review.Body ?? "" }
            .Where(part => part.Length > 0));

    private static async Task<List<GithubComment>> ReviewThreadAsync(Commands commands, long number, long comment)
    {
        var listed = Parse(await commands.PagesRawAsync($"pulls/{number}/comments?per_page=100").ConfigureAwait(false));
        var comments = new List<GithubComment>();
        foreach (var entry in PagesOf(listed))
        {
            try { comments.Add(ParseComment(entry)); }
            catch (FormatException) { }
        }
        var root = comments.FirstOrDefault(item => item.Id == comment)?.InReplyToId ?? comment;
        return comments.Where(item => item.Id == root || item.InReplyToId == root)
            .OrderBy(item => item.CreatedAt ?? "", StringComparer.Ordinal).ToList();
    }

    private static List<ContextMessage> ThreadMessages(List<GithubComment> thread, Func<GithubComment, string> id)
    {
        var messages = new List<ContextMessage>();
        var first = thread.Count > 0 ? thread[0] : null;
        foreach (var item in thread)
        {
            var message = item == first
                ? GithubMessage(item, string.Join("\n\n", new[] { ReviewPlace(item), item.Body ?? "" }.Where(part => part.Length > 0)), id(item))
                : GithubMessage(item, item.Body ?? "", id(item));
            if (item != first && first is not null) message.ReplyTo = id(first);
            messages.Add(message);
        }
        return messages;
    }

    private static JsonObject MessagesPayload(List<ContextMessage> messages, int skipped = 0)
    {
        var payload = new JsonObject
        {
            ["messages"] = new JsonArray(messages.Select(message => (JsonNode?)MessageJson(message)).ToArray()),
        };
        if (skipped > 0) payload["skipped"] = skipped;
        return payload;
    }

    /// <summary>
    /// Reads an Issue or PR, a page of its comments or reviews, a review thread, or a CI snapshot as model-facing
    /// <c>{ id, from, at, text, reply_to?, path?, line?, url }</c> messages rather than raw GitHub API records.
    /// </summary>
    public static async Task<JsonObject> ReadGithubAsync(Commands commands, string resource)
    {
        var commit = CommitResource.Match(resource);
        if (commit.Success)
            return (await PullChecksAsync(commands, commit.Groups[1].Value).ConfigureAwait(false)).ToJson();
        var match = ResourcePattern.Match(resource);
        if (!match.Success) throw new InvalidOperationException(ResourceHelp);
        var kind = match.Groups[1].Value;
        var number = match.Groups[2].Value;
        var section = match.Groups[3].Success ? match.Groups[3].Value : null;
        var page = match.Groups[4].Success ? match.Groups[4].Value : "1";
        if (kind == "issues" && section is "reviews" or "checks" or "thread")
            throw new InvalidOperationException("Reviews, review threads and checks require a pull request");
        var path = $"{kind}/{number}";
        if (section == "checks")
        {
            if (match.Groups[4].Success) throw new InvalidOperationException("Checks do not take a page number");
            var pr = Parse(await commands.ApiAsync(path).ConfigureAwait(false));
            var sha = Text((pr as JsonObject)?["head"]?["sha"]) ?? throw new InvalidOperationException("The pull request has no head commit");
            return (await PullChecksAsync(commands, sha).ConfigureAwait(false)).ToJson();
        }
        if (section == "thread")
        {
            if (!match.Groups[4].Success)
                throw new InvalidOperationException("Name the review thread by one of its comments: github/pulls/<number>/thread/<comment-id>");
            var thread = await ReviewThreadAsync(commands, long.Parse(number, CultureInfo.InvariantCulture), long.Parse(page, CultureInfo.InvariantCulture)).ConfigureAwait(false);
            if (thread.Count == 0) throw new InvalidOperationException("No review comment of this PR has that id");
            return MessagesPayload(ThreadMessages(thread, item => item.Id.ToString(CultureInfo.InvariantCulture)));
        }
        if (section is null)
        {
            var node = Parse(await commands.ApiAsync(path).ConfigureAwait(false));
            var item = ParseIssue(node);
            var payload = new JsonObject
            {
                ["number"] = item.Number,
                ["title"] = item.Title,
                ["state"] = item.State,
            };
            if (BoolOf((node as JsonObject)?["merged"]) == true) payload["merged"] = true;
            if (BoolOf((node as JsonObject)?["draft"]) == true) payload["draft"] = true;
            var head = Text((node as JsonObject)?["head"]?["ref"]);
            var @base = Text((node as JsonObject)?["base"]?["ref"]);
            if (head is not null && @base is not null)
            {
                payload["head"] = head;
                payload["base"] = @base;
            }
            if ((node as JsonObject)?["labels"] is JsonArray labels && labels.Count > 0)
                payload["labels"] = new JsonArray(labels.Select(label => (JsonNode?)(Text(label?["name"]) ?? "")).ToArray());
            var message = MessageJson(GithubMessage(item, item.Body ?? "", item.Number.ToString(CultureInfo.InvariantCulture)));
            foreach (var pair in message) payload[pair.Key] = pair.Value?.DeepClone();
            return payload;
        }
        var listed = Parse(await commands.ApiAsync($"{path}/{section}?per_page=20&page={page}").ConfigureAwait(false));
        var comments = new List<GithubComment>();
        var skipped = 0;
        if (listed is JsonArray array)
        {
            foreach (var entry in array)
            {
                try { comments.Add(ParseComment(entry)); }
                catch (FormatException) { skipped++; }
            }
        }
        var messages = comments.Select(item => section == "reviews"
            ? GithubMessage(new GithubComment
            {
                Id = item.Id,
                Body = item.Body,
                User = item.User,
                HtmlUrl = item.HtmlUrl,
                CreatedAt = item.SubmittedAt ?? item.CreatedAt,
                SubmittedAt = item.SubmittedAt,
                State = item.State,
                CommitId = item.CommitId,
                Path = item.Path,
                Line = item.Line,
                OriginalLine = item.OriginalLine,
                DiffHunk = item.DiffHunk,
                InReplyToId = item.InReplyToId,
            }, ReviewText(item), item.Id.ToString(CultureInfo.InvariantCulture))
            : WithReply(GithubMessage(item, item.Body ?? "", item.Id.ToString(CultureInfo.InvariantCulture)), item)).ToList();
        var result = MessagesPayload(messages, skipped);
        if (listed is JsonArray listedArray && listedArray.Count == 20)
            result["next_resource"] = $"github/{kind}/{number}/{section}/{int.Parse(page, CultureInfo.InvariantCulture) + 1}";
        return result;
    }

    private static ContextMessage WithReply(ContextMessage message, GithubComment item)
    {
        if (item.InReplyToId is not null) message.ReplyTo = item.InReplyToId.Value.ToString(CultureInfo.InvariantCulture);
        return message;
    }

    /// <summary>Reads one page of an Issue or PR conversation (with the Issue/PR description first on page 1), using comment URLs as message IDs.</summary>
    private static async Task<(List<ContextMessage> Messages, string? Next, int Skipped)> ConversationPageAsync(Commands commands, long number, int page)
    {
        var messages = new List<ContextMessage>();
        if (page == 1)
        {
            var issueNode = Parse(await commands.ApiAsync($"issues/{number}").ConfigureAwait(false));
            var issue = ParseIssue(issueNode);
            messages.Add(GithubMessage(issue, $"{issue.Title}\n\n{issue.Body ?? ""}", issue.HtmlUrl ?? ""));
        }
        var listed = Parse(await commands.ApiAsync($"issues/{number}/comments?per_page=100&page={page}").ConfigureAwait(false));
        var skipped = 0;
        if (listed is JsonArray array)
        {
            foreach (var entry in array)
            {
                try
                {
                    var comment = ParseComment(entry);
                    messages.Add(GithubMessage(comment, comment.Body ?? "", comment.HtmlUrl ?? comment.Id.ToString(CultureInfo.InvariantCulture)));
                }
                catch (FormatException) { skipped++; }
            }
            return (messages, array.Count == 100 ? (page + 1).ToString(CultureInfo.InvariantCulture) : null, skipped);
        }
        return (messages, null, skipped);
    }

    /// <summary>
    /// Context reader for a GitHub Trigger: reads the review thread for an inline review comment (whose first comment is its
    /// root and parent), or the Issue/PR conversation by page otherwise (whose first page is its root and parent).
    /// </summary>
    public static SourceThreadContext ThreadContext() => new()
    {
        MessageId = trigger => trigger.Url ?? "",
        Read = async (commands, trigger, part, cursor, extra, signal) =>
        {
            // The default branch's CI has no conversation; its Trigger is its context.
            if (trigger.Meta["branch"] is JsonValue branchValue && branchValue.GetValueKind() == JsonValueKind.String)
            {
                var message = new ContextMessage
                {
                    Id = trigger.Url ?? trigger.Id,
                    From = "CI",
                    At = trigger.At,
                    Text = trigger.Text,
                    Bot = true,
                };
                return new ContextPart
                {
                    Messages = new List<ContextMessage> { message },
                    Body = new JsonObject { ["status"] = "branch_ci", ["messages"] = new JsonArray(MessageJson(message)) },
                    Status = "branch_ci",
                };
            }
            var number = LongOf(trigger.Meta["number"]) ?? 0;
            var commentId = Text(trigger.Meta["kind"]) == "inline" ? LongOf(trigger.Meta["commentId"]) : null;
            if (commentId is not null)
            {
                var thread = await ReviewThreadAsync(commands, number, commentId.Value).ConfigureAwait(false);
                var messages = ThreadMessages(thread, item => item.HtmlUrl ?? item.Id.ToString(CultureInfo.InvariantCulture));
                var read = part == "thread" ? messages : messages.Take(1).ToList();
                return new ContextPart
                {
                    Messages = read,
                    Body = new JsonObject
                    {
                        ["status"] = "review_thread",
                        ["messages"] = new JsonArray(read.Select(message => (JsonNode?)MessageJson(message)).ToArray()),
                    },
                    Status = "review_thread",
                };
            }
            var page = int.TryParse(cursor ?? "1", CultureInfo.InvariantCulture, out var parsed) ? parsed : 1;
            var (conversation, next, skipped) = await ConversationPageAsync(commands, number, page).ConfigureAwait(false);
            var body = MessagesPayload(conversation, skipped);
            body["next_resource"] = next;
            return new ContextPart { Messages = conversation, Next = next, Body = body };
        },
    };
}
