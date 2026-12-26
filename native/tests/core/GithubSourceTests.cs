using System.Text.Json;
using System.Text.Json.Nodes;
using RHarness.Core;
using Xunit;

namespace RHarness.Core.Tests;

public class GithubSourceTests
{
    private static Commands FakeCommands(TempDir temp, string responsesJson)
    {
        var script = Path.Combine(temp.FullName, "fake-gh.js");
        File.WriteAllText(script, $$"""
            const responses = {{responsesJson}};
            const args = process.argv.slice(2);
            const api = args[1] || '';
            const key = api.replace(/^repos\/[^/]+\/[^/]+\//, '');
            if (!(key in responses)) { console.error('no fake response for ' + key); process.exit(1); }
            process.stdout.write(JSON.stringify(responses[key]));
            """);
        var body = OperatingSystem.IsWindows()
            ? $"node \"{script}\" %*"
            : $"node \"{script}\" \"$@\"";
        var gh = TempDir.WriteExecutable(temp.FullName, "gh", body);
        var deployment = new Deployment
        {
            StateDir = temp.FullName,
            Repository = "acme/widgets",
            Github = new GithubDeployment { Cli = gh, Login = "alice" },
        };
        return new Commands(() => deployment, new Dictionary<string, string?>(), CancellationToken.None);
    }

    private static GithubComment Comment(long id = 1, string? body = "body", string login = "alice", string? type = "User", string? url = null, string? createdAt = "2026-01-01T00:00:00Z")
        => new()
        {
            Id = id,
            Body = body,
            User = new GithubUser { Login = login, Type = type },
            HtmlUrl = url,
            CreatedAt = createdAt,
        };

    [Fact]
    public void AddressChannelAndPageHelpers()
    {
        Assert.Equal("github:12", GithubSource.Channel(12).Thread);
        Assert.Equal("12", GithubSource.Channel(12).Address["number"]);
        Assert.Equal("github:12", GithubSource.Channel(12, "https://github.com/acme/widgets/pull/12#discussion_r9").Thread);
        Assert.Equal("https://github.com/acme/widgets/issues/12", GithubSource.PageUrl("acme/widgets", 12));
        Assert.Equal("https://github.com/acme/widgets/pull/12", GithubSource.PageUrl("acme/widgets", 12, pr: true));
        var issue = GithubSource.Address("https://github.com/acme/widgets/issues/12", "acme/widgets");
        Assert.NotNull(issue);
        Assert.Equal(12, issue!.Number);
        Assert.False(issue.Pr);
        Assert.Null(issue.Discussion);
        var discussion = GithubSource.Address("https://github.com/acme/widgets/pull/12#discussion_r99", "ACME/Widgets");
        Assert.True(discussion!.Pr);
        Assert.Equal(99, discussion.Discussion);
        var api = GithubSource.Address("https://api.github.com/repos/acme/widgets/pulls/7", "acme/widgets");
        Assert.True(api!.Pr);
        Assert.Equal(7, api.Number);
        Assert.Null(GithubSource.Address("https://github.com/other/repo/issues/1", "acme/widgets"));
        Assert.Null(GithubSource.Address("https://github.com/acme/widgets/commit/abc", "acme/widgets"));
    }

    [Fact]
    public void HumanLoginAndMentions()
    {
        Assert.True(GithubSource.IsHumanLogin(new GithubUser { Login = "alice" }));
        Assert.True(GithubSource.IsHumanLogin(new GithubUser { Login = "alice", Type = "User" }));
        Assert.False(GithubSource.IsHumanLogin(new GithubUser { Login = "dependabot[bot]", Type = "Bot" }));
        Assert.False(GithubSource.IsHumanLogin(new GithubUser { Login = "someone", Type = "Bot" }));
        Assert.True(GithubSource.Mentions("hey @alice please", "alice"));
        Assert.True(GithubSource.Mentions("@alice", "alice"));
        Assert.False(GithubSource.Mentions("mail@alice.com", "alice"));
        Assert.False(GithubSource.Mentions("@alicex", "alice"));
        Assert.False(GithubSource.Mentions("@alice-bot", "alice"));
        Assert.True(GithubSource.Mentions("hello @Alice.", "alice"));
    }

    [Fact]
    public void ReviewPlaceAndCommentText()
    {
        var comment = Comment();
        comment.Path = "src/app.ts";
        comment.Line = 10;
        comment.DiffHunk = "@@ -1,3 +1,3 @@\n line1\n-line2\n+line2\n line3\n line4";
        var place = GithubSource.ReviewPlace(comment);
        Assert.StartsWith("src/app.ts:10\n", place);
        Assert.Equal("+line2\n line3\n line4", place.Split('\n')[1..].Aggregate((a, b) => a + "\n" + b));
        Assert.Equal("body", GithubSource.CommentText(comment, "conversation"));
        Assert.Equal($"src/app.ts:10\n+line2\n line3\n line4\n\nbody", GithubSource.CommentText(comment, "inline"));
        var review = Comment(body: "looks good");
        review.State = "APPROVED";
        review.CommitId = "abc123";
        Assert.Equal("APPROVED review of commit abc123\n\nlooks good", GithubSource.CommentText(review, "review"));
        review.State = "COMMENTED";
        Assert.Equal("looks good", GithubSource.CommentText(review, "review"));
        var empty = Comment(body: null);
        Assert.Equal("", GithubSource.CommentText(empty, "conversation"));
    }

    [Fact]
    public void CommentIssueAndPullTriggersCarryIdentityThreadAndMeta()
    {
        var comment = Comment(id: 55, body: "please fix @dsh", url: "https://github.com/acme/widgets/pull/12#discussion_r55");
        comment.UpdatedAt = "2026-01-02T00:00:00Z";
        comment.SubmittedAt = "2026-01-03T00:00:00Z";
        var pull = new GithubPullRef { Number = 12, IsPr = true, PrAuthor = "bob" };
        var trigger = GithubSource.CommentTrigger(comment, pull, "inline", "dsh");
        Assert.Equal("github", trigger.Source);
        Assert.Equal("12", trigger.Threads[0].Id);
        Assert.Equal("alice", trigger.Actor.Id);
        Assert.True(trigger.Human);
        Assert.Equal("mention", trigger.Addressed);
        Assert.Equal("2026-01-02T00:00:00Z", trigger.At);
        Assert.Equal("github:12", trigger.Channel!.Thread);
        Assert.Equal("https://github.com/acme/widgets/pull/12#discussion_r55", trigger.Url);
        Assert.Equal(12L, trigger.Meta["number"]!.GetValue<long>());
        Assert.True(trigger.Meta["isPr"]!.GetValue<bool>());
        Assert.Equal("bob", trigger.Meta["prAuthor"]!.GetValue<string>());
        Assert.Equal("inline", trigger.Meta["kind"]!.GetValue<string>());
        Assert.Equal(55L, trigger.Meta["commentId"]!.GetValue<long>());

        // Bot comments are not human, and an agent's own comment is not a human request either.
        var bot = GithubSource.CommentTrigger(Comment(id: 56, login: "bot[bot]", type: "Bot"), pull, "conversation", "alice");
        Assert.False(bot.Human);
        Assert.Null(bot.Addressed);
        var self = GithubSource.CommentTrigger(Comment(id: 57, login: "Alice"), pull, "conversation", "alice");
        Assert.False(self.Human);

        var issue = new GithubIssue
        {
            Number = 7,
            Title = "Broken",
            Body = "details @alice",
            User = new GithubUser { Login = "bob", Type = "User" },
            CreatedAt = "2026-01-01T00:00:00Z",
            HtmlUrl = "https://github.com/acme/widgets/issues/7",
        };
        var issueTrigger = GithubSource.IssueTrigger(issue, "alice");
        Assert.Equal("Broken\n\ndetails @alice", issueTrigger.Text);
        Assert.Equal("mention", issueTrigger.Addressed);
        Assert.Equal("https://github.com/acme/widgets/issues/7", issueTrigger.Url);
        Assert.False(issueTrigger.Meta["isPr"]!.GetValue<bool>());
        Assert.Equal("issue", issueTrigger.Meta["kind"]!.GetValue<string>());
        var pullTrigger = GithubSource.PullTrigger(issue, "alice");
        Assert.True(pullTrigger.Meta["isPr"]!.GetValue<bool>());
        Assert.Equal("bob", pullTrigger.Meta["prAuthor"]!.GetValue<string>());
        Assert.Equal("pull", pullTrigger.Meta["kind"]!.GetValue<string>());
        Assert.Equal(issueTrigger.Id, pullTrigger.Id);
    }

    [Fact]
    public void CiTriggersAndFacts()
    {
        var branch = GithubSource.BranchCiTrigger("main", "abcdef1234", 3, "CI failed", "https://github.com/acme/widgets/commits/abcdef1234");
        Assert.Equal("ci:main", branch.Threads[0].Id);
        Assert.False(branch.Human);
        Assert.Equal("", branch.Actor.Id);
        Assert.Null(branch.Channel);
        Assert.True(branch.Meta["ci"]!.GetValue<bool>());
        Assert.Equal("main", branch.Meta["branch"]!.GetValue<string>());
        Assert.Equal(3L, branch.Meta["revision"]!.GetValue<long>());
        var ci = GithubSource.CiTrigger(12, "https://github.com/acme/widgets/pull/12", "bob", 2, "CI passed");
        Assert.Equal("12", ci.Threads[0].Id);
        Assert.Equal("github:12", ci.Channel!.Thread);
        Assert.Equal("bob", ci.Meta["prAuthor"]!.GetValue<string>());
    }

    [Fact]
    public void CiCountsSummaryFailuresAndFact()
    {
        var snapshot = new CiSnapshot
        {
            Head = "abcdef1234567",
            Checks = new List<CiCheck>
            {
                new() { Name = "build", Status = "completed", Conclusion = "failure" },
                new() { Name = "test", Status = "in_progress", Conclusion = null },
                new() { Name = "lint", Status = "completed", Conclusion = "success" },
                new() { Name = "skip", Status = "completed", Conclusion = "skipped" },
            },
            Statuses = new List<CiStatus>
            {
                new() { Context = "ci/legacy", State = "error" },
                new() { Context = "ci/pending", State = "pending" },
                new() { Context = "ci/ok", State = "success" },
            },
        };
        var counts = GithubSource.CiCounts(snapshot);
        Assert.Equal(2, counts.Failed);
        Assert.Equal(2, counts.Running);
        var summary = GithubSource.CiSummary(snapshot, "PR #12", "github/pulls/12/checks");
        Assert.StartsWith("CI failed 2/7 on PR #12 at abcdef1: build, ci/legacy; 2 still running\n", summary);
        Assert.EndsWith("Read github/pulls/12/checks for every check.", summary);
        Assert.Equal(new[] { "build", "ci/legacy" }, GithubSource.CiFailures(snapshot));
        var fact = GithubSource.CiFact(counts);
        Assert.True(fact["problem"]!.GetValue<bool>());
        Assert.Equal("2", fact["value"]!.GetValue<string>());
        Assert.Equal("CI failed", fact["label"]!["en"]!.GetValue<string>());
        var running = GithubSource.CiFact((0, 3));
        Assert.False(running.ContainsKey("problem"));
        Assert.Equal("CI running", running["label"]!["en"]!.GetValue<string>());
        var passed = GithubSource.CiFact((0, 0));
        Assert.Equal("CI", passed["label"]!.GetValue<string>());
        Assert.Equal("passed", passed["value"]!["en"]!.GetValue<string>());
        var many = new CiSnapshot
        {
            Head = "abcdef1234567",
            Checks = Enumerable.Range(0, 7).Select(index => new CiCheck { Name = $"c{index}", Status = "completed", Conclusion = "failure" }).ToList(),
        };
        Assert.Contains("c0, c1, c2, c3, c4, and 2 more", GithubSource.CiSummary(many, "main", "read"));
        var passedSummary = GithubSource.CiSummary(new CiSnapshot { Head = "abcdef1234567", Checks = new List<CiCheck> { new() { Name = "a", Status = "completed", Conclusion = "success" } } }, "main", "read");
        Assert.StartsWith("CI passed 1/1 on main at abcdef1", passedSummary);
        var runningSummary = GithubSource.CiSummary(new CiSnapshot { Head = "abcdef1234567", Checks = new List<CiCheck> { new() { Name = "a", Status = "in_progress" } } }, "main", "read");
        Assert.StartsWith("CI running 1/1 on main at abcdef1: a", runningSummary);
    }

    [Fact]
    public async Task PullChecksReadsCheckRunsAndLatestStatuses()
    {
        using var temp = new TempDir();
        var commands = FakeCommands(temp, """
            {
              "commits/sha1/check-runs?per_page=100": [[{"check_runs":[{"name":"test","status":"completed","conclusion":"success"}]},{"check_runs":[{"name":"build","status":"in_progress","conclusion":null}]}]],
              "commits/sha1/statuses?per_page=100": [[{"context":"ci/a","state":"pending"},{"context":"ci/a","state":"success"},{"context":"ci/b","state":"error"}]]
            }
            """);
        var snapshot = await GithubSource.PullChecksAsync(commands, "sha1");
        Assert.Equal("sha1", snapshot.Head);
        Assert.Equal(new[] { "build", "test" }, snapshot.Checks.Select(check => check.Name));
        Assert.Equal("in_progress", snapshot.Checks[0].Status);
        Assert.Equal(new[] { "ci/a", "ci/b" }, snapshot.Statuses.Select(status => status.Context));
        // The first status per context is the latest one.
        Assert.Equal("pending", snapshot.Statuses[0].State);
    }

    [Fact]
    public async Task ReadGithubReadsIssueCommentsChecksAndThreads()
    {
        using var temp = new TempDir();
        var commands = FakeCommands(temp, """
            {
              "issues/5": {"number":5,"title":"Broken","state":"open","body":"details","user":{"login":"bob","type":"User"},"created_at":"2026-01-01T00:00:00Z","html_url":"https://github.com/acme/widgets/issues/5","id":100},
              "issues/5/comments?per_page=20&page=1": [{"id":101,"body":"a comment","user":{"login":"alice","type":"User"},"html_url":"https://github.com/acme/widgets/issues/5#issuecomment-101","created_at":"2026-01-02T00:00:00Z"}],
              "pulls/9": {"number":9,"title":"PR","state":"open","body":"pr body","draft":true,"merged":false,"head":{"ref":"feature","sha":"sha9"},"base":{"ref":"main"},"labels":[{"name":"bug"},{"name":"ui"}],"user":{"login":"bob","type":"User"},"created_at":"2026-01-01T00:00:00Z","html_url":"https://github.com/acme/widgets/pull/9","id":200},
              "pulls/9/comments?per_page=100": [[{"id":301,"body":"root comment","user":{"login":"alice","type":"User"},"html_url":"https://github.com/acme/widgets/pull/9#discussion_r301","created_at":"2026-01-02T00:00:00Z","path":"src/a.ts","line":4,"diff_hunk":"@@ -1 +1 @@\n+code"},{"id":302,"body":"reply","user":{"login":"bob","type":"User"},"html_url":"https://github.com/acme/widgets/pull/9#discussion_r302","created_at":"2026-01-03T00:00:00Z","in_reply_to_id":301,"path":"src/a.ts","line":4}]],
              "commits/sha9/check-runs?per_page=100": [[{"check_runs":[{"name":"test","status":"completed","conclusion":"failure"}]}]],
              "commits/sha9/statuses?per_page=100": [[]]
            }
            """);
        var issue = await GithubSource.ReadGithubAsync(commands, "github/issues/5");
        Assert.Equal(5L, issue["number"]!.GetValue<long>());
        Assert.Equal("Broken", issue["title"]!.GetValue<string>());
        Assert.Equal("open", issue["state"]!.GetValue<string>());
        Assert.Equal("bob", issue["from"]!.GetValue<string>());
        Assert.Equal("details", issue["text"]!.GetValue<string>());
        Assert.Equal("5", issue["id"]!.GetValue<string>());
        var comments = await GithubSource.ReadGithubAsync(commands, "github/issues/5/comments");
        var message = comments["messages"]![0]!;
        Assert.Equal("101", message["id"]!.GetValue<string>());
        Assert.Equal("a comment", message["text"]!.GetValue<string>());
        // Fewer than 20 comments means there is no next page.
        Assert.False(comments.ContainsKey("next_resource"));
        var pull = await GithubSource.ReadGithubAsync(commands, "github/pulls/9");
        Assert.True(pull["draft"]!.GetValue<bool>());
        Assert.Equal("feature", pull["head"]!.GetValue<string>());
        Assert.Equal("main", pull["base"]!.GetValue<string>());
        Assert.Equal("bug", pull["labels"]![0]!.GetValue<string>());
        Assert.False(pull.ContainsKey("merged"));
        var checks = await GithubSource.ReadGithubAsync(commands, "github/pulls/9/checks");
        Assert.Equal("sha9", checks["head"]!.GetValue<string>());
        Assert.Equal("failure", checks["checks"]![0]!["conclusion"]!.GetValue<string>());
        var thread = await GithubSource.ReadGithubAsync(commands, "github/pulls/9/thread/302");
        var threadMessages = thread["messages"]!.AsArray();
        Assert.Equal(2, threadMessages.Count);
        Assert.Contains("src/a.ts:4", threadMessages[0]!["text"]!.GetValue<string>());
        Assert.Equal("301", threadMessages[1]!["reply_to"]!.GetValue<string>());
        await Assert.ThrowsAsync<InvalidOperationException>(() => GithubSource.ReadGithubAsync(commands, "github/issues/5/checks"));
        await Assert.ThrowsAsync<InvalidOperationException>(() => GithubSource.ReadGithubAsync(commands, "github/unknown/1"));
        await Assert.ThrowsAsync<InvalidOperationException>(() => GithubSource.ReadGithubAsync(commands, "github/pulls/9/thread"));
    }

    [Fact]
    public async Task ThreadContextReadsConversationInlineThreadAndBranchCi()
    {
        using var temp = new TempDir();
        var commands = FakeCommands(temp, """
            {
              "issues/5": {"number":5,"title":"Broken","state":"open","body":"details","user":{"login":"bob","type":"User"},"created_at":"2026-01-01T00:00:00Z","html_url":"https://github.com/acme/widgets/issues/5","id":100},
              "issues/5/comments?per_page=100&page=1": [{"id":101,"body":"a comment","user":{"login":"alice","type":"User"},"html_url":"https://github.com/acme/widgets/issues/5#issuecomment-101","created_at":"2026-01-02T00:00:00Z"}],
              "issues/5/comments?per_page=100&page=2": [],
              "pulls/9/comments?per_page=100": [[{"id":301,"body":"root comment","user":{"login":"alice","type":"User"},"html_url":"https://github.com/acme/widgets/pull/9#discussion_r301","created_at":"2026-01-02T00:00:00Z","path":"src/a.ts","line":4,"diff_hunk":"@@ -1 +1 @@\n+code"},{"id":302,"body":"reply","user":{"login":"bob","type":"User"},"html_url":"https://github.com/acme/widgets/pull/9#discussion_r302","created_at":"2026-01-03T00:00:00Z","in_reply_to_id":301,"path":"src/a.ts","line":4}]]
            }
            """);
        var context = GithubSource.ThreadContext();
        var issueTrigger = new Trigger
        {
            Id = "github:issue:5",
            Source = "github",
            Url = "https://github.com/acme/widgets/issues/5",
            At = "2026-01-01T00:00:00Z",
            Text = "Broken",
            Meta = new JsonObject { ["number"] = 5, ["kind"] = "issue" },
        };
        Assert.Equal("https://github.com/acme/widgets/issues/5", context.MessageId(issueTrigger));
        var page = await context.Read(commands, issueTrigger, "root", null, new JsonObject(), CancellationToken.None);
        Assert.Equal(2, page.Messages.Count);
        Assert.Equal("https://github.com/acme/widgets/issues/5", page.Messages[0].Id);
        Assert.Equal("Broken\n\ndetails", page.Messages[0].Text);
        Assert.Equal("a comment", page.Messages[1].Text);
        Assert.Null(page.Next);
        var second = await context.Read(commands, issueTrigger, "thread", "2", new JsonObject(), CancellationToken.None);
        Assert.Empty(second.Messages);
        Assert.Null(second.Next);

        var inlineTrigger = new Trigger
        {
            Id = "github:comment:301",
            Source = "github",
            Url = "https://github.com/acme/widgets/pull/9#discussion_r301",
            At = "2026-01-02T00:00:00Z",
            Text = "root comment",
            Meta = new JsonObject { ["number"] = 9, ["kind"] = "inline", ["commentId"] = 301 },
        };
        var rootOnly = await context.Read(commands, inlineTrigger, "root", null, new JsonObject(), CancellationToken.None);
        Assert.Single(rootOnly.Messages);
        Assert.Equal("review_thread", rootOnly.Status);
        var fullThread = await context.Read(commands, inlineTrigger, "thread", null, new JsonObject(), CancellationToken.None);
        Assert.Equal(2, fullThread.Messages.Count);
        Assert.Equal("https://github.com/acme/widgets/pull/9#discussion_r301", fullThread.Messages[1].ReplyTo);

        var branchTrigger = new Trigger
        {
            Id = "github:ci:branch:main:1",
            Source = "github",
            Url = "https://github.com/acme/widgets/commits/abc",
            At = "2026-01-01T00:00:00Z",
            Text = "CI failed",
            Meta = new JsonObject { ["ci"] = true, ["branch"] = "main" },
        };
        var branch = await context.Read(commands, branchTrigger, "root", null, new JsonObject(), CancellationToken.None);
        Assert.Equal("branch_ci", branch.Status);
        var ciMessage = Assert.Single(branch.Messages);
        Assert.True(ciMessage.Bot);
        Assert.Equal("CI", ciMessage.From);
        Assert.Equal("CI failed", ciMessage.Text);
    }
}
