namespace RHarness.Core;

/// <summary>Host dependencies for orchestration passes.</summary>
public interface IPassesHost
{
    Engine Engine { get; }
    Effects Effects { get; }
    IHealthEntry Health { get; }
    CancellationToken Lifetime { get; }
    bool Configured();
    bool Closing();
}

/// <summary>
/// Schedules and serializes orchestration passes that kick due Effects and advance Engine evaluations.
/// Runtime manages its lifecycle, while sources, tools, Settings and HTTP routes trigger immediate passes when new work
/// arrives or state changes. Updates the runtime HealthEntry when a pass fails and clears the error after a later success.
/// </summary>
public sealed class Passes
{
    private readonly IPassesHost _host;
    private readonly object _gate = new();
    private CancellationTokenSource? _timer;
    private bool _stopped;
    private Task? _pumping;
    private Task? _pumpAgain;

    public Passes(IPassesHost host)
    {
        _host = host;
    }

    public void Start()
    {
        if (_stopped) return;
        var timer = new CancellationTokenSource();
        _timer = timer;
        var token = timer.Token;
        _ = Task.Run(async () =>
        {
            try
            {
                while (!token.IsCancellationRequested)
                {
                    await Task.Delay(2000, token).ConfigureAwait(false);
                    Request();
                }
            }
            catch (OperationCanceledException)
            {
                // Stopped.
            }
        });
    }

    /// <summary>Stops the timer and waits for running passes; queued work waits for a later start.</summary>
    public async Task StopAsync()
    {
        _stopped = true;
        _timer?.Cancel();
        await AwaitSettledAsync(_pumping).ConfigureAwait(false);
        await AwaitSettledAsync(_pumpAgain).ConfigureAwait(false);
    }

    public string Receive(Trigger trigger)
    {
        if (_host.Closing()) throw new InvalidOperationException("Orchestrator is stopping");
        var result = _host.Engine.Receive(trigger);
        if (result == "stored") Request();
        return result;
    }

    public void Request()
    {
        _ = HandleRequestAsync();
    }

    private async Task HandleRequestAsync()
    {
        var health = _host.Health;
        try
        {
            await PumpAsync().ConfigureAwait(false);
            if (health.Get()?.State != "error" || _host.Lifetime.IsCancellationRequested) return;
            health.Set(new Health { State = "ready", Detail = "Orchestrator is ready", At = JsDate.NowIso() });
        }
        catch (Exception error)
        {
            health.Set(new Health { State = "error", Detail = $"A pass failed: {error}", At = JsDate.NowIso() });
        }
    }

    /// <summary>Wait until no pass or effect that can start now is running.</summary>
    public async Task IdleAsync()
    {
        for (;;)
        {
            await AwaitSettledAsync(_pumping).ConfigureAwait(false);
            await AwaitSettledAsync(_pumpAgain).ConfigureAwait(false);
            await _host.Effects.IdleAsync().ConfigureAwait(false);
            if (_pumping is null && _pumpAgain is null) return;
        }
    }

    /// <summary>Run one pass, coalescing concurrent callers into a single follow-up pass.</summary>
    public Task PumpAsync()
    {
        // Do not assess, dispatch or send while waiting for setup; queued work waits for the restart that completes setup.
        if (!_host.Configured() || _host.Closing()) return Task.CompletedTask;
        lock (_gate)
        {
            if (_pumping is null)
            {
                var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                _pumping = completion.Task;
                try
                {
                    _host.Effects.Kick();
                    if (!_host.Closing()) _host.Engine.EvaluateDue();
                    completion.SetResult();
                }
                catch (Exception error)
                {
                    completion.SetException(error);
                }
                finally
                {
                    _pumping = null;
                }
                return completion.Task;
            }
            if (_pumpAgain is null)
            {
                var previous = _pumping;
                _pumpAgain = Task.Run(async () =>
                {
                    try { await previous.ConfigureAwait(false); } catch { /* the follow-up runs regardless */ }
                    _pumpAgain = null;
                    await PumpAsync().ConfigureAwait(false);
                });
            }
            return _pumpAgain;
        }
    }

    private static async Task AwaitSettledAsync(Task? task)
    {
        if (task is null) return;
        try { await task.ConfigureAwait(false); }
        catch { /* callers observe failures through health */ }
    }
}
