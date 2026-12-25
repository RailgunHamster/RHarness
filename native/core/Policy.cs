using System.Text.Json;
using System.Text.Json.Nodes;

namespace RHarness.Core;

/// <summary>Policy gating, Mandate revalidation, assessment outcomes and settings change effects.</summary>
public static class PolicyRules
{
    public const string PolicyRevision = "mandate-v3";

    public static string PolicyVersion(Settings settings)
        => Ids.Key(PolicyRevision, JsJson.Serialize(new
        {
            rules = settings.Policy.Rules,
            mode = settings.Eval.Mode,
            sources = settings.Policy.Sources,
        }));

    public static AllowedEntry? AllowedSender(Settings settings, ActorRef actor)
        => settings.Policy.Sources.TryGetValue(actor.Source, out var part)
            ? part.Allowed.FirstOrDefault(entry => TextUtil.SameName(entry.Id, actor.Id))
            : null;

    /// <summary>Look up actor in the Source's bots policy list, whose messages are admitted as inferred candidates at most.</summary>
    public static AllowedEntry? ListedBot(Settings settings, ActorRef actor)
    {
        if (!settings.Policy.Sources.TryGetValue(actor.Source, out var part)) return null;
        if (part.Extra is null || !part.Extra.TryGetValue("bots", out var bots)) return null;
        if (bots.ValueKind != JsonValueKind.Array) return null;
        var entries = new List<AllowedEntry>();
        foreach (var item in bots.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object) return null;
            var parsed = ParseAllowedLenient(item);
            if (parsed is null) return null;
            entries.Add(parsed);
        }
        return entries.FirstOrDefault(entry => TextUtil.SameName(entry.Id, actor.Id));
    }

    private static AllowedEntry? ParseAllowedLenient(JsonElement item)
    {
        string? id = null;
        string? name = null;
        var seenName = false;
        foreach (var property in item.EnumerateObject())
        {
            if (property.Name == "id")
            {
                if (property.Value.ValueKind != JsonValueKind.String) return null;
                id = property.Value.GetString()!.Trim();
            }
            else if (property.Name == "name")
            {
                if (property.Value.ValueKind != JsonValueKind.String) return null;
                seenName = true;
                name = property.Value.GetString()!.Trim();
            }
            else return null;
        }
        if (id is null || id.Length < 1 || id.Length > 200) return null;
        if (seenName && name!.Length > 100) return null;
        return new AllowedEntry { Id = id, Name = name };
    }

    public static bool AnyoneAllowed(Settings settings)
        => settings.Policy.Sources.Values.Any(part => part.Allowed.Count > 0);

    public static string SenderName(AllowedEntry entry) => string.IsNullOrEmpty(entry.Name) ? entry.Id : entry.Name;

    /// <summary>Check whether a thread has tickets of its own (excluding context-only subscriptions).</summary>
    public static bool Participating(Thread thread, IReadOnlyList<Ticket> tickets)
    {
        var ids = new List<string>(thread.Subscriptions);
        ids.AddRange(tickets.Select(ticket => ticket.Id));
        return ids.Any(id => thread.Context?.Contains(id) != true);
    }

    public static string? AdmissionCellFor(bool allowed, bool addressed)
        => allowed ? addressed ? null : "listedUnaddressed" : addressed ? "unlistedAddressed" : "unlistedUnaddressed";

    public static string AdmissionOf(Settings settings, string source, string? row, string cell)
    {
        string? configured = null;
        if (row is not null && settings.Policy.Sources.TryGetValue(source, out var part)
            && part.Admission.TryGetValue(row, out var admission))
        {
            configured = cell switch
            {
                "listedUnaddressed" => admission.ListedUnaddressed,
                "unlistedAddressed" => admission.UnlistedAddressed,
                "unlistedUnaddressed" => admission.UnlistedUnaddressed,
                _ => null,
            };
        }
        return configured ?? Admissions.Default(cell);
    }

    private static int StrengthOf(string admission) => admission switch
    {
        Admissions.Explicit => 2,
        Admissions.Inferred => 1,
        _ => 0,
    };

    public static bool DirectionAllowed(AdmissionDirection? direction)
        => direction is not null
            && direction.ImplementationRequested
            && direction.TargetBasis is "specified" or "existing-standard"
            && !direction.RequiresDesignDecision
            && !string.IsNullOrWhiteSpace(direction.Evidence);

    /// <summary>Validate an assessment against enabled rules and convert it into an engine AssessmentOutcome.</summary>
    public static AssessmentOutcome AssessmentOutcomeOf(Assessment assessment, Settings settings, Strength strength)
    {
        var enabled = settings.Policy.Rules.Where(rule => rule.Enabled).ToList();
        var judged = assessment.RuleAssessments;
        var ids = judged.Select(item => item.RuleId).ToHashSet();
        if (judged.Count != enabled.Count || ids.Count != judged.Count || enabled.Any(rule => !ids.Contains(rule.Id)))
            throw new InvalidOperationException("Exactly one assessment for every enabled rule is required; disabled, unknown or missing rule IDs are not allowed");
        var matches = judged.Where(item => item.Matched)
            .Select(item => new RuleMatch { RuleId = item.RuleId, Reason = item.Reason }).ToList();
        var audit = new JsonObject();
        var matchesArray = new JsonArray();
        foreach (var match in matches)
            matchesArray.Add(new JsonObject { ["rule_id"] = match.RuleId, ["reason"] = match.Reason });
        audit["matches"] = matchesArray;
        var judgedArray = new JsonArray();
        foreach (var item in judged)
            judgedArray.Add(new JsonObject
            {
                ["rule_id"] = item.RuleId,
                ["reason"] = item.Reason,
                ["matched"] = item.Matched,
            });
        audit["rule_assessments"] = judgedArray;
        audit["direction"] = assessment.Direction is null
            ? null
            : JsonSerializer.SerializeToNode(assessment.Direction, JsJson.Options);
        if (!string.IsNullOrEmpty(assessment.IntentEvidence))
            audit["intent_evidence"] = assessment.IntentEvidence;
        if (assessment.Decision != "accept")
            return new AssessmentOutcome { Kind = assessment.Decision, Reason = assessment.Reason, Audit = audit };
        if (!DirectionAllowed(assessment.Direction))
            return new AssessmentOutcome { Kind = "ignore", Reason = new Reason("directionUnsettled"), Audit = audit };
        if (matches.Count == 0)
            return new AssessmentOutcome { Kind = "ignore", Reason = new Reason("noRuleMatched"), Audit = audit };
        if (string.IsNullOrEmpty(assessment.IntentEvidence))
            throw new InvalidOperationException("Acceptance requires intent_evidence");
        if (strength == Strength.Inferred && settings.Eval.Mode != "auto")
        {
            audit["would_accept"] = true;
            audit["proposal"] = new JsonObject
            {
                ["title"] = assessment.Title,
                ["scope"] = assessment.Scope,
                ["worktree_name"] = assessment.WorktreeName,
            };
            return new AssessmentOutcome
            {
                Kind = "ignore",
                Reason = new Reason("observed", new Dictionary<string, string> { ["text"] = assessment.Reason }),
                Audit = audit,
            };
        }
        return new AssessmentOutcome
        {
            Kind = "accept",
            Title = assessment.Title,
            Scope = assessment.Scope,
            Reason = assessment.Reason,
            Acknowledgement = string.IsNullOrEmpty(assessment.Acknowledgement) ? null : assessment.Acknowledgement,
            Rules = matches.Select(match => match.RuleId).ToList(),
            Audit = audit,
            Name = string.IsNullOrEmpty(assessment.WorktreeName) ? null : assessment.WorktreeName,
        };
    }

    /// <summary>Compute how a settings change from old to now affects the authorization or matched rules of each open ticket.</summary>
    public static Dictionary<string, PolicyEffect> PolicyEffects(IReadOnlyList<Ticket> tickets, Settings oldSettings,
        Settings nowSettings, Func<Settings, ISourceScope> scope)
    {
        var before = new SettingsPolicy(oldSettings, scope(oldSettings));
        var after = new SettingsPolicy(nowSettings, scope(nowSettings));
        var effects = new Dictionary<string, PolicyEffect>();
        foreach (var ticket in tickets)
        {
            var ruleChanges = new List<PolicyRuleChange>();
            foreach (var id in ticket.Mandate.Basis.Rules ?? new List<string>())
            {
                var was = oldSettings.Policy.Rules.FirstOrDefault(rule => rule.Id == id);
                var isNow = nowSettings.Policy.Rules.FirstOrDefault(rule => rule.Id == id);
                if (isNow is null || !isNow.Enabled)
                {
                    if (was?.Enabled == true)
                        ruleChanges.Add(new PolicyRuleChange { Id = id, Name = was.Name, Change = "disabled" });
                }
                else if (JsJson.Serialize(was) != JsJson.Serialize(isNow))
                {
                    ruleChanges.Add(new PolicyRuleChange
                    {
                        Id = id,
                        Name = isNow.Name,
                        Change = "changed",
                        Instruction = isNow.Instruction,
                    });
                }
            }
            var effect = new PolicyEffect();
            var any = false;
            if (ruleChanges.Count > 0)
            {
                effect.Rules = ruleChanges;
                any = true;
            }
            if (before.Revalidate(ticket.Mandate) && !after.Revalidate(ticket.Mandate))
            {
                // With the previous accept mode and rules, the Mandate holds unless the sender or receiving scope lost authorization.
                var asBefore = new Settings
                {
                    Paused = nowSettings.Paused,
                    Sources = nowSettings.Sources,
                    Policy = new PolicyConfig { Rules = oldSettings.Policy.Rules, Sources = nowSettings.Policy.Sources },
                    Eval = oldSettings.Eval,
                    Executor = nowSettings.Executor,
                };
                if (!new SettingsPolicy(asBefore, scope(nowSettings)).Revalidate(ticket.Mandate))
                {
                    effect.RequesterAllowed = false;
                    effect.Requester = ticket.Mandate.Actor;
                    any = true;
                }
                else if (ticket.Mandate.Strength == Strength.Inferred && oldSettings.Eval.Mode == "auto"
                    && nowSettings.Eval.Mode != "auto")
                {
                    effect.Proactive = false;
                    any = true;
                }
            }
            if (any) effects[ticket.Id] = effect;
        }
        return effects;
    }

    public static SettingsPolicy SettingsPolicyOf(Settings settings, ISourceScope sources) => new(settings, sources);
}

/// <summary>Build the active Policy for gating incoming Triggers and revalidating existing Ticket Mandates.</summary>
public sealed class SettingsPolicy : IPolicy
{
    private readonly Settings _settings;
    private readonly ISourceScope _sources;
    private readonly string _mode;

    public SettingsPolicy(Settings settings, ISourceScope sources)
    {
        _settings = settings;
        _sources = sources;
        _mode = settings.Eval.Mode;
        Version = PolicyRules.PolicyVersion(settings);
    }

    public string Version { get; }
    public bool Paused => _settings.Paused;
    public int EvalTimeoutMs => _settings.Eval.TimeoutSeconds * 1000;

    public GateResult Gate(Trigger trigger, Thread thread, IReadOnlyList<Ticket> tickets)
    {
        if (!trigger.Human) return MachineGate(trigger);
        var allowed = PolicyRules.AllowedSender(_settings, trigger.Actor);
        var scope = _sources.Scope(trigger.Source, trigger.Meta);
        var row = scope.Listened ? scope.Row : null;
        var recorded = new MandateBasis { Source = trigger.Source, Scope = JsonTools.Clone(trigger.Meta) };
        if (row is not null) recorded.Row = row;
        if (allowed is not null) recorded.Sender = PolicyRules.SenderName(allowed);
        if (allowed is not null && !string.IsNullOrEmpty(trigger.Addressed))
        {
            var basis = recorded.Clone();
            basis.Via = "addressed";
            basis.Addressed = trigger.Addressed;
            return GateResult.Admit(Strength.Explicit, basis);
        }
        var cell = PolicyRules.AdmissionCellFor(allowed is not null, !string.IsNullOrEmpty(trigger.Addressed))!;
        // Unaddressed messages only use the admission table when the Source observes all messages in that scope.
        var receivable = !string.IsNullOrEmpty(trigger.Addressed) || (scope.Listened && scope.Observed);
        var admission = receivable ? PolicyRules.AdmissionOf(_settings, trigger.Source, row, cell) : Admissions.Ignore;
        var admissionBasis = recorded.Clone();
        admissionBasis.Via = "admission";
        admissionBasis.Cell = cell;
        if (!string.IsNullOrEmpty(trigger.Addressed)) admissionBasis.Addressed = trigger.Addressed;
        // Check explicit admission cells before thread follow-ups so a thread's tickets never weaken an explicit request.
        if (admission == Admissions.Explicit)
            return GateResult.Admit(Strength.Explicit, admissionBasis);
        // Direct-message threads belong to one sender, and inferred follow-ups require an accept mode other than off.
        if (!(trigger.Addressed == "direct" && allowed is null)
            && (allowed is not null || _mode != "off")
            && PolicyRules.Participating(thread, tickets))
        {
            var followBasis = recorded.Clone();
            followBasis.Via = "followup";
            return GateResult.Admit(allowed is not null ? Strength.Explicit : Strength.Inferred, followBasis);
        }
        if (admission == Admissions.Inferred && _mode != "off")
        {
            var inferredBasis = admissionBasis.Clone();
            inferredBasis.HasObservation = true;
            inferredBasis.ObservationMode = _mode;
            return GateResult.Admit(Strength.Inferred, inferredBasis);
        }
        return GateResult.Reject(allowed is null
            ? "not_a_member"
            : receivable && admission == Admissions.Ignore ? "admission_ignored" : "no_mention");
    }

    /// <summary>Gate non-human triggers: only listed bots and senderless system/CI events may pass.</summary>
    private GateResult MachineGate(Trigger trigger)
    {
        var hasActor = !string.IsNullOrEmpty(trigger.Actor.Id);
        var bot = hasActor ? PolicyRules.ListedBot(_settings, trigger.Actor) : null;
        if (hasActor && bot is null) return GateResult.Reject("not_human");
        var scope = _sources.Scope(trigger.Source, trigger.Meta);
        if (!scope.Listened || (string.IsNullOrEmpty(trigger.Addressed) && !scope.Observed))
            return GateResult.Reject("not_human");
        var recorded = new MandateBasis { Source = trigger.Source, Scope = JsonTools.Clone(trigger.Meta) };
        if (scope.Row is not null) recorded.Row = scope.Row;
        var addressed = string.IsNullOrEmpty(trigger.Addressed) ? null : trigger.Addressed;
        if (bot is not null)
        {
            if (_mode == "off") return GateResult.Reject("admission_ignored");
            var basis = recorded.Clone();
            basis.Via = "bot";
            basis.Sender = PolicyRules.SenderName(bot);
            if (addressed is not null) basis.Addressed = addressed;
            basis.HasObservation = true;
            basis.ObservationMode = _mode;
            return GateResult.Admit(Strength.Inferred, basis);
        }
        const string cell = "unlistedUnaddressed";
        if (PolicyRules.AdmissionOf(_settings, trigger.Source, scope.Row, cell) != Admissions.Inferred || _mode == "off")
            return GateResult.Reject("admission_ignored");
        var admissionBasis = recorded.Clone();
        admissionBasis.Via = "admission";
        admissionBasis.Cell = cell;
        admissionBasis.HasObservation = true;
        admissionBasis.ObservationMode = _mode;
        return GateResult.Admit(Strength.Inferred, admissionBasis);
    }

    public bool AdmitsInferred(IReadOnlyList<string> rules)
        => _mode == "auto" && rules.Count > 0
            && rules.All(id => _settings.Policy.Rules.Any(rule => rule.Enabled && rule.Id == id));

    public bool Revalidate(Mandate mandate)
    {
        var basis = mandate.Basis;
        var source = basis.Source;
        ScopeResult? current = !string.IsNullOrEmpty(source) && basis.Scope is not null
            ? _sources.Scope(source, basis.Scope)
            : null;
        if (current is not null && !current.Listened) return false;
        bool RulesOn(List<string>? rules)
            => (rules ?? new List<string>()).All(id =>
                _settings.Policy.Rules.Any(rule => rule.Enabled && rule.Id == id));
        // Explicit follow-ups remain valid; inferred follow-ups require auto mode and enabled matched rules.
        if (basis.Via == "followup")
            return mandate.Strength == Strength.Explicit || (_mode == "auto" && RulesOn(basis.Rules));
        // A bot's candidate holds only while the bot remains on its Source's bot list.
        if (basis.Via == "bot" && PolicyRules.ListedBot(_settings, mandate.Actor) is null) return false;
        if (basis.Via == "admission")
        {
            var cell = basis.Cell;
            var listed = PolicyRules.AllowedSender(_settings, mandate.Actor) is not null;
            // A listed sender who addresses the agent is always explicit and uses no table cell.
            if (cell == "unlistedAddressed" && listed) return true;
            // A sender added to the allowed list since acceptance moves to the listed cell.
            var nowCell = cell == "unlistedUnaddressed" && listed ? "listedUnaddressed" : cell;
            if (nowCell == "listedUnaddressed" && !listed) return false;
            var admission = PolicyRules.AdmissionOf(_settings, source ?? "",
                current?.Listened == true ? current.Row : null, nowCell ?? "");
            if (StrengthRank(admission) < StrengthRank(mandate.Strength)) return false;
            if (mandate.Strength == Strength.Explicit) return true;
        }
        else if (basis.Via != "bot" && PolicyRules.AllowedSender(_settings, mandate.Actor) is null)
        {
            return false;
        }
        // Observed/inferred Mandates hold only while auto mode is active and all matched rules remain enabled.
        if (basis.Via is "admission" or "listed" or "bot" && basis.HasObservation)
            return _mode == "auto" && RulesOn(basis.Rules);
        return true;
    }

    private static int StrengthRank(string admission) => admission switch
    {
        Admissions.Explicit => 2,
        Admissions.Inferred => 1,
        _ => 0,
    };

    private static int StrengthRank(Strength strength) => strength == Strength.Explicit ? 2 : 1;
}
