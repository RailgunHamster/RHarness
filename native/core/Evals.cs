namespace RHarness.Core;

/// <summary>Evals: the Thread-level assessments of queued Triggers, and the Decisions they end with.</summary>
public sealed class Evals : EnginePart
{
    private const int Requeues = 2;
    private readonly Tickets _tickets;

    public Evals(EngineOptions options, Tickets tickets) : base(options)
    {
        _tickets = tickets;
    }

    /// <summary>Expire a Thread's Eval past its deadline, keeping its deadline through a processing pause.</summary>
    public void Due(Thread thread, IPolicy policy)
    {
        var evaluation = thread.Evaluating;
        if (evaluation is null || (policy.Paused && evaluation.PausedAt is not null)) return;
        var now = Now();
        if (policy.Paused)
        {
            evaluation.PausedAt = now;
        }
        else if (evaluation.PausedAt is not null)
        {
            var deadline = JsDate.Parse(evaluation.Deadline);
            var current = JsDate.Parse(now);
            var pausedAt = JsDate.Parse(evaluation.PausedAt);
            if (deadline is null || current is null || pausedAt is null)
                throw new InvalidOperationException("Eval timestamps are not valid ISO times");
            evaluation.Deadline = JsDate.ToIso((long)(deadline.Value + current.Value - pausedAt.Value));
            evaluation.PausedAt = null;
        }
        else if (evaluation.Delivered is not null && string.CompareOrdinal(evaluation.Deadline, now) <= 0)
        {
            Expire(thread);
            return;
        }
        else return;
        Repo.Threads.Save(thread);
    }

    /// <summary>An Eval's candidate reached the assessor's Session: its deadline counts from now.</summary>
    public void Delivered(string evalId, IPolicy policy)
    {
        var thread = Repo.Threads.Active().FirstOrDefault(item => item.Evaluating?.Id == evalId);
        if (thread?.Evaluating is null || thread.Evaluating.Delivered is not null) return;
        var now = Now();
        thread.Evaluating.Delivered = now;
        var current = JsDate.Parse(now) ?? throw new InvalidOperationException("Clock is not a valid ISO time");
        thread.Evaluating.Deadline = JsDate.ToIso((long)(current + policy.EvalTimeoutMs));
        Repo.Threads.Save(thread);
    }

    /// <summary>Requeue the Triggers of an expired Eval up to Requeues times, then record it unavailable.</summary>
    private void Expire(Thread thread)
    {
        var expired = (thread.Expired ?? 0) + 1;
        if (expired > Requeues)
        {
            Finish(thread, thread.Evaluating!, new Finished
            {
                Kind = "unavailable",
                Reason = new List<Reason> { new("timeout") },
            });
            return;
        }
        var evaluation = thread.Evaluating!;
        var triggerIds = new List<string>(evaluation.TriggerIds);
        thread.Evaluating = null;
        thread.Expired = expired;
        thread.Pending = triggerIds.Concat(thread.Pending.Where(item => !triggerIds.Contains(item))).ToList();
        Repo.Threads.Save(thread);
        Options.Assessor.Release(evaluation.Id);
    }

    /// <summary>Start one Eval of the Triggers queued on a Thread, judged by the gate, and ask the assessor for it.</summary>
    public void Start(string threadKey, IPolicy policy)
    {
        var thread = Repo.Threads.Get(threadKey)!;
        var at = Now();
        // A person's follow-up a ticket still decides is that ticket's.
        bool Delivered(string id)
        {
            var trigger = Repo.Triggers.Get(id);
            return trigger is not null && Owners(trigger).Count > 0;
        }
        if (thread.Pending.Any(Delivered))
        {
            var followups = thread.Pending.Where(Delivered).ToList();
            thread.Pending = thread.Pending.Where(id => !followups.Contains(id)).ToList();
            Repo.Threads.Save(thread);
            foreach (var triggerId in followups) Emit(new TriggerFollowupEvent(Now(), triggerId));
            if (thread.Pending.Count == 0) return;
        }
        // Triggers that already originated a ticket cannot lend authority or spawn a duplicate ticket.
        var accepted = Accepted(thread.Key);
        var started = thread.Pending.Where(accepted.ContainsKey).ToList();
        Reason StartedTicket(string id) => new("startedTicket",
            new Dictionary<string, string> { ["ticket"] = accepted[id].TicketId! }, id);
        if (started.Count > 0)
            Ignore(thread, started, started.Select(StartedTicket).ToList(), policy, at);
        var triggers = thread.Pending.Select(id => Repo.Triggers.Get(id)).Where(t => t is not null).Select(t => t!).ToList();
        var tickets = TicketsOnThread(thread);
        var reasons = new List<Reason>();
        (Trigger Trigger, Strength Strength, MandateBasis Basis)? strongest = null;
        foreach (var trigger in triggers)
        {
            var gate = policy.Gate(trigger, thread, tickets);
            if (!gate.Admissible)
            {
                reasons.Add(new Reason(gate.Reason ?? "", triggerId: trigger.Id));
                continue;
            }
            var later = gate.Strength == strongest?.Strength
                && string.CompareOrdinal(trigger.At, strongest.Value.Trigger.At) >= 0;
            var weaker = strongest is null || StrengthText.Stronger(strongest.Value.Strength, gate.Strength) != strongest.Value.Strength;
            if (weaker || later) strongest = (trigger, gate.Strength, gate.Basis!);
        }
        if (strongest is null)
        {
            if (thread.Pending.Count > 0)
                Ignore(thread, new List<string>(thread.Pending),
                    reasons.Count > 0 ? reasons : new List<Reason> { new("noAdmissible") }, policy, at);
            Repo.Threads.Save(thread);
            return;
        }
        var evalId = Ids.Key(new[] { "eval", thread.Key, policy.Version, at }.Concat(thread.Pending).ToArray());
        var current = JsDate.Parse(at) ?? throw new InvalidOperationException("Clock is not a valid ISO time");
        var deadline = JsDate.ToIso((long)(current + policy.EvalTimeoutMs));
        var selected = strongest.Value;
        thread.Evaluating = new Evaluation
        {
            Id = evalId,
            ThreadKey = thread.Key,
            TriggerIds = new List<string>(thread.Pending),
            Primary = selected.Trigger.Id,
            Strength = selected.Strength,
            Actor = selected.Trigger.Actor,
            Basis = selected.Basis,
            PolicyVersion = policy.Version,
            StartedAt = at,
            Deadline = deadline,
        };
        thread.Pending = new List<string>();
        Repo.Threads.Save(thread);
        foreach (var trigger in triggers)
        {
            var disposition = Repo.Triggers.Disposition(trigger.Id) ?? new TriggerDisposition { At = at };
            disposition.EvalId = evalId;
            Repo.Triggers.SaveDisposition(trigger.Id, disposition);
        }
        Emit(new EvalStartedEvent(Now(), evalId, thread.Key, thread.Evaluating.TriggerIds, selected.Strength));
        Options.Assessor.Request(CandidateOf(thread));
    }

    /// <summary>The candidate of the Eval that holds triggerId, or null while no Eval holds it.</summary>
    public Candidate? Candidate(string triggerId)
    {
        var thread = Holding(triggerId);
        return thread is not null ? CandidateOf(thread) : null;
    }

    /// <summary>Decide a Trigger: the Eval that holds it, or a direct Eval of it alone when none does.</summary>
    public Decision Decide(string triggerId, Outcome outcome)
    {
        var trigger = Repo.Triggers.Get(triggerId);
        if (trigger is null) throw new UserError("unknownTrigger");
        var held = Holding(triggerId);
        if (!string.IsNullOrEmpty(outcome.EvalId) && held?.Evaluating?.Id != outcome.EvalId)
            throw new UserError("evalFinished", new Dictionary<string, string> { ["eval"] = outcome.EvalId! });
        // Prevent a replayed trigger that already created a ticket from spawning a second one.
        var earlier = outcome.Kind == "accept" ? Accepted(Model.ThreadKey(trigger.Threads[0])).GetValueOrDefault(triggerId) : null;
        if (earlier is not null)
        {
            var others = held?.Evaluating?.TriggerIds.Where(id => id != triggerId).ToList() ?? new List<string>();
            if (held is not null && others.Count > 0)
            {
                var evaluation = held.Evaluating!;
                Reassess(held, new Reason("acceptedBefore", new Dictionary<string, string> { ["trigger"] = triggerId }), new List<string> { triggerId });
            }
            else if (held is not null)
            {
                var evaluation = held.Evaluating!;
                Finish(held, evaluation, new Finished
                {
                    Kind = "ignore",
                    Reason = new List<Reason>
                    {
                        new("startedTicket", new Dictionary<string, string> { ["ticket"] = earlier.TicketId! }, triggerId),
                    },
                });
            }
            return earlier;
        }
        // A follow-up that reached a ticket is its worker's to judge: the main Session may only stop the work on it.
        if (outcome.Kind != "stop") LeftToWorkers(trigger);
        var thread = held ?? ThreadFor(trigger.Threads[0]);
        var underlying = held?.Evaluating
            ?? DirectEval(thread, trigger, outcome.Kind, outcome.Kind == "stop" ? outcome.TicketId : null);
        // An inferred candidate is accepted only on enabled rules its assessment matched.
        if (outcome.Kind == "accept" && underlying.Strength != Strength.Explicit
            && !Policy().AdmitsInferred(outcome.Rules ?? new List<string>()))
            throw new UserError("notExplicit");
        return DecideEval(thread, underlying, outcome);
    }

    /// <summary>Queue a stored Trigger for a fresh Eval on its primary Thread.</summary>
    public bool Reevaluate(string triggerId)
    {
        if (!Requeue(triggerId)) return false;
        Emit(new TriggerRequeuedEvent(Now(), triggerId));
        return true;
    }

    private bool Requeue(string triggerId)
    {
        var trigger = Repo.Triggers.Get(triggerId);
        if (trigger is null) throw new UserError("unknownTrigger");
        if (Holding(triggerId) is not null) return false;
        QueueForEval(trigger);
        var disposition = Repo.Triggers.Disposition(triggerId) ?? new TriggerDisposition { At = Now() };
        disposition.Requeued = true;
        Repo.Triggers.SaveDisposition(triggerId, disposition);
        return true;
    }

    /// <summary>Record that a ticket's Executor hands back a Trigger that reached it as beyond the ticket.</summary>
    public bool Handback(string ticketId, string triggerId, string reason)
    {
        var ticket = Require(ticketId);
        if (!ticket.Inputs.Any(input => input.Kind == "trigger" && input.TriggerId == triggerId))
            throw new UserError("notReached");
        if (Repo.Triggers.Disposition(triggerId)?.Handbacks?.Any(item => item.TicketId == ticketId) == true)
            throw new UserError("handedBack");
        return HandBack(ticketId, Repo.Triggers.Get(triggerId)!, reason);
    }

    /// <summary>Marks an unavailable Decision dismissed so the overview lists it no more.</summary>
    public Decision Dismiss(string decisionId)
    {
        var decision = Repo.Decisions.Get(decisionId);
        if (decision?.Kind != "unavailable") throw new UserError("unknownProblem");
        decision.Dismissed = true;
        Repo.Decisions.Save(decision);
        return decision;
    }

    /// <summary>Take a Trigger out of its Thread's queue because it was routed by hand.</summary>
    public void Withdraw(Trigger trigger)
    {
        var thread = Repo.Threads.Get(Model.ThreadKey(trigger.Threads[0]));
        if (thread is null || !thread.Pending.Contains(trigger.Id)) return;
        thread.Pending = thread.Pending.Where(id => id != trigger.Id).ToList();
        Repo.Threads.Save(thread);
    }

    /// <summary>End the Eval that holds a Trigger routed to a ticket.</summary>
    public void Routed(string triggerId, string ticketId)
    {
        var held = Holding(triggerId);
        var reason = new Reason("routed", new Dictionary<string, string> { ["ticket"] = ticketId });
        if (held?.Evaluating?.TriggerIds.Count == 1)
        {
            Finish(held, held.Evaluating, new Finished { Kind = "ignore", Reason = new List<Reason> { reason } });
        }
        else if (held is not null)
        {
            reason.TriggerId = triggerId;
            Reassess(held, reason, new List<string> { triggerId });
        }
    }

    /// <summary>Start the Evals in progress again under the new Policy version, and say that it changed.</summary>
    public void PolicyChanged(string from, string to)
    {
        foreach (var thread in Repo.Threads.Active())
            if (thread.Evaluating is not null) Reassess(thread, new Reason("policyChanged"));
        Emit(new PolicyChangedEvent(Now(), from, to));
    }

    /// <summary>End a Thread's Eval as unavailable for reason and queue its Triggers, except without, for a new Eval.</summary>
    private Decision Reassess(Thread thread, Reason reason, List<string>? without = null)
    {
        without ??= new List<string>();
        var evaluation = thread.Evaluating!;
        var ids = evaluation.TriggerIds.Where(id => !without.Contains(id)).ToList();
        var decision = Finish(thread, evaluation, new Finished
        {
            Kind = "unavailable",
            Reason = new List<Reason> { reason },
        });
        var current = Repo.Threads.Get(thread.Key)!;
        current.Pending = ids.Concat(current.Pending.Where(id => !ids.Contains(id))).ToList();
        Repo.Threads.Save(current);
        return decision;
    }

    /// <summary>The Thread whose Eval holds a Trigger.</summary>
    private Thread? Holding(string triggerId)
    {
        var trigger = Repo.Triggers.Get(triggerId);
        if (trigger is null || trigger.Threads.Count == 0) return null;
        var thread = Repo.Threads.Get(Model.ThreadKey(trigger.Threads[0]));
        return thread?.Evaluating?.TriggerIds.Contains(triggerId) == true ? thread : null;
    }

    private Candidate CandidateOf(Thread thread)
    {
        var evaluation = thread.Evaluating!;
        var triggers = evaluation.TriggerIds
            .Select(id => Repo.Triggers.Get(id)).Where(t => t is not null).Select(t => t!).ToList();
        return new Candidate
        {
            EvalId = evaluation.Id,
            Thread = thread,
            Triggers = triggers,
            Strength = evaluation.Strength,
            PolicyVersion = evaluation.PolicyVersion,
            Tickets = TicketsOnThread(thread),
        };
    }

    /// <summary>Record that the queued Triggers ids of a Thread start no Eval, for reason, and take them out of its queue.</summary>
    private void Ignore(Thread thread, List<string> ids, List<Reason> reason, IPolicy policy, string at)
    {
        var evaluation = new Evaluation
        {
            Id = Ids.Key(new[] { "eval", thread.Key, "ignored", policy.Version, at }.Concat(ids).ToArray()),
            ThreadKey = thread.Key,
            TriggerIds = new List<string>(ids),
            Strength = Strength.Inferred,
            Actor = new ActorRef(thread.Ref.Source, ""),
            Basis = new MandateBasis { Via = "followup" },
            PolicyVersion = policy.Version,
            StartedAt = at,
            Deadline = at,
        };
        Record(thread, evaluation, new Finished { Kind = "ignore", Reason = reason });
        thread.Pending = thread.Pending.Where(id => !ids.Contains(id)).ToList();
        thread.Expired = null;
    }

    /// <summary>The accept Decisions of the Triggers whose primary Thread is threadKey, by Trigger.</summary>
    private Dictionary<string, Decision> Accepted(string threadKey)
    {
        var accepted = new Dictionary<string, Decision>();
        foreach (var decision in Repo.Decisions.ByThread(threadKey))
        {
            if (decision.Kind != "accept" || string.IsNullOrEmpty(decision.TicketId)) continue;
            foreach (var id in decision.TriggerIds)
                if (!accepted.ContainsKey(id)) accepted[id] = decision;
        }
        return accepted;
    }

    /// <summary>A gate-only Eval of one Trigger, for an outcome decided without a queued Eval.</summary>
    private Evaluation DirectEval(Thread thread, Trigger trigger, string kind, string? ticketId)
    {
        var policy = Policy();
        var gate = policy.Gate(trigger, thread, TicketsOnThread(thread));
        if (!gate.Admissible)
            throw new UserError("notAdmissible", new Dictionary<string, string> { ["reason"] = gate.Reason ?? "" });
        var at = Now();
        if (thread.Pending.Contains(trigger.Id))
        {
            thread.Pending = thread.Pending.Where(id => id != trigger.Id).ToList();
            Repo.Threads.Save(thread);
        }
        var parts = new List<string> { "eval", thread.Key, "direct", trigger.Id, kind };
        if (!string.IsNullOrEmpty(ticketId)) parts.Add(ticketId);
        parts.Add(at);
        var id = Ids.Key(parts.ToArray());
        return new Evaluation
        {
            Id = id,
            ThreadKey = thread.Key,
            TriggerIds = new List<string> { trigger.Id },
            Primary = trigger.Id,
            Strength = gate.Strength,
            Actor = trigger.Actor,
            Basis = gate.Basis!,
            PolicyVersion = policy.Version,
            StartedAt = at,
            Deadline = at,
        };
    }

    /// <summary>Apply an outcome to an Eval of a Thread: the one in progress, or a gate-only one.</summary>
    private Decision DecideEval(Thread thread, Evaluation evaluation, AssessmentOutcome outcome)
    {
        // Requeue if Policy changed without a live policyChanged call.
        if (Policy().Version != evaluation.PolicyVersion)
        {
            if (thread.Evaluating?.Id == evaluation.Id) return Reassess(thread, new Reason("policyChanged"));
            return Finish(thread, evaluation, new Finished
            {
                Kind = "unavailable",
                Reason = new List<Reason> { new("policyChanged") },
                Audit = outcome.Audit,
            });
        }
        // An inferred candidate ignored without an assessment, from its card, says so beside the reason given.
        var unassessed = outcome.Kind == "ignore" && evaluation.Strength != Strength.Explicit && outcome.Audit is null
            ? new List<Reason> { new("ignoredFromCard") }
            : new List<Reason>();
        if (outcome.Kind is "ignore" or "unavailable")
        {
            return Finish(thread, evaluation, new Finished
            {
                Kind = outcome.Kind,
                Reason = unassessed.Append(outcome.Reason.ToReason()).ToList(),
                Audit = outcome.Audit,
            });
        }
        if (outcome.Kind == "stop")
        {
            var ticket = string.IsNullOrEmpty(outcome.TicketId) ? null : Repo.Tickets.Get(outcome.TicketId);
            if (ticket is null || !Model.LiveTicket(ticket))
            {
                return Finish(thread, evaluation, new Finished
                {
                    Kind = "ignore",
                    Reason = new List<Reason> { new("stopUnknown") },
                    Audit = outcome.Audit,
                });
            }
            if (evaluation.Strength != Strength.Explicit)
            {
                return Finish(thread, evaluation, new Finished
                {
                    Kind = "ignore",
                    Reason = new List<Reason> { new("stopNotExplicit") },
                    Audit = outcome.Audit,
                });
            }
            var decision = Finish(thread, evaluation, new Finished
            {
                Kind = "stop",
                Reason = new List<Reason> { outcome.Reason.ToReason() },
                TicketId = ticket.Id,
                Audit = outcome.Audit,
            });
            _tickets.End(ticket.Id, "human", "stopped", Now(), outcome.Reason.AsText);
            return decision;
        }
        return Accept(thread, evaluation, outcome);
    }

    /// <summary>Record an accept with the Mandate the Eval gives, and have Tickets create its ticket.</summary>
    private Decision Accept(Thread thread, Evaluation evaluation, AssessmentOutcome outcome)
    {
        var at = Now();
        var basis = evaluation.Basis.Clone();
        if (outcome.Rules is not null) basis.Rules = new List<string>(outcome.Rules);
        var mandate = new Mandate
        {
            Strength = evaluation.Strength,
            PolicyVersion = evaluation.PolicyVersion,
            Basis = basis,
            Actor = evaluation.Actor,
            Scope = outcome.Scope ?? "",
        };
        var ticketId = Ids.Key("ticket", evaluation.Id);
        var decision = Finish(thread, evaluation, new Finished
        {
            Kind = "accept",
            Reason = new List<Reason> { outcome.Reason.ToReason() },
            Audit = outcome.Audit,
            Mandate = mandate,
            TicketId = ticketId,
        });
        _tickets.Create(ticketId, decision.Id, mandate, evaluation, outcome, at);
        return decision;
    }

    /// <summary>Record an Eval's Decision; the Thread's own Eval ends with it, while a gate-only one leaves it going.</summary>
    private Decision Finish(Thread thread, Evaluation evaluation, Finished outcome)
    {
        var decision = Record(thread, evaluation, outcome);
        if (thread.Evaluating?.Id != evaluation.Id) return decision;
        thread.Evaluating = null;
        thread.Expired = null;
        Repo.Threads.Save(thread);
        Options.Assessor.Release(evaluation.Id);
        return decision;
    }

    private Decision Record(Thread thread, Evaluation evaluation, Finished outcome)
    {
        var at = Now();
        var decision = new Decision
        {
            Id = Ids.Key("decision", evaluation.Id),
            EvalId = evaluation.Id,
            ThreadKey = thread.Key,
            TriggerIds = new List<string>(evaluation.TriggerIds),
            PolicyVersion = evaluation.PolicyVersion,
            At = at,
            Kind = outcome.Kind,
            Reason = outcome.Reason,
            Strength = evaluation.Strength,
            TicketId = outcome.TicketId,
            Mandate = outcome.Mandate,
            Audit = outcome.Audit,
        };
        Repo.Decisions.Save(decision);
        foreach (var id in evaluation.TriggerIds)
        {
            var disposition = Repo.Triggers.Disposition(id) ?? new TriggerDisposition { At = at };
            disposition.EvalId = evaluation.Id;
            disposition.DecisionId = decision.Id;
            Repo.Triggers.SaveDisposition(id, disposition);
        }
        Emit(new DecisionRecordedEvent(Now(), decision.Id, decision.Kind, thread.Key));
        return decision;
    }

    /// <summary>What an Eval ends with, as its Decision records it.</summary>
    private sealed class Finished
    {
        public string Kind { get; set; } = "";
        public List<Reason> Reason { get; set; } = new();
        public System.Text.Json.Nodes.JsonObject? Audit { get; set; }
        public string? TicketId { get; set; }
        public Mandate? Mandate { get; set; }
    }
}
