using System.Globalization;

namespace RHarness.Core;

/// <summary>Typed key-value record keys grouped by the single component that owns each family (names mirror src/kv.ts).</summary>
public static class Kv
{
    public static class Store
    {
        public const string Schema = "schema";
    }

    public static class Settings
    {
        public const string Revision = "settings-revision";
        public static string Block(string block) => "settings-block-revision:" + block;
        public static string Version(int revision) => "settings-version:" + revision.ToString(CultureInfo.InvariantCulture);
    }

    public static class Prompts
    {
        public const string Revision = "prompt-revision";
        public static string Version(int revision) => "prompt-version:" + revision.ToString(CultureInfo.InvariantCulture);
        public static string BuiltIn(string baseKey) => "prompt-built-in:" + baseKey;
    }

    public static class Runtime
    {
        public const string MasterId = "master-id";
    }

    public static class Sessions
    {
        public static string Prompts(string session) => "session-prompts:" + session;
    }

    public static class Queues
    {
        public const string Relays = "relay-queue";
        public const string Unsubscribed = "subscription-results";
        public const string Prompts = "prompt-notification";
        public const string Settings = "settings-notification";
    }

    public static class Sources
    {
        public static string Labels(string source) => "source-labels:" + source;
    }

    public static class Github
    {
        public const string Since = "github-since";
        public const string Retries = "github-retry";
        public static string Cursor(int number) => "github-cursor:" + number.ToString(CultureInfo.InvariantCulture);
        public static string Stream(string stream) => "github-stream:" + stream;
        public const string BranchCi = "github-branch-ci";
        public static string Ci(int number) => "github-ci:" + number.ToString(CultureInfo.InvariantCulture);
    }

    public static class Feishu
    {
        public const string Chats = "feishu-chats";
        public static string History(string chat) => "feishu-history:" + chat;
        public static string Topics(string chat) => "feishu-history-threads:" + chat;
        public static string Seen(string thread) => "thread-seen:" + thread;
        public static string Initialized(string thread) => "thread-initialized:" + thread;
    }

    public static class Panel
    {
        public static string Messages(string conversation) => "panel-messages:" + conversation;
    }

    public static class Nodes
    {
        public const string Registry = "worker-nodes-registry";
        public static string Dispatch(string sessionId) => "worker-turn-grant:" + sessionId;
        public static string TicketNode(string ticketId) => "ticket-worker-node:" + ticketId;
    }

    public static class DeviceGroup
    {
        public const string Identity = "device-group-identity";
        public const string Packet = "device-group-packet";
    }

    public static class ModelProfiles
    {
        public const string Config = "model-profiles-config";
    }

    public static class Schedules
    {
        public const string Reviews = "panel-scheduled-reviews";
    }

    public static class Discovery
    {
        public const string State = "proactive-discovery-state-v2";
        public const string Feedback = "discovery-feedback-v1";
    }

    public static class Browser
    {
        public const string Paused = "browser-input-paused";
    }

    public static class Memory
    {
        public const string Items = "memory-plugin-entries";
        public const string Deletions = "memory-plugin-deletions";
    }

    public static class Plugins
    {
        public const string State = "plugin-registry-state";
        public static string Config(string pluginId) => "plugin-custom-config:" + pluginId;
    }

    public static class Assistant
    {
        public const string Messages = "claw-assistant-messages";
        public const string ContextConfig = "claw-assistant-context-config";
        public const string Questions = "claw-assistant-questions";
    }

    public static class Persona
    {
        public const string Config = "assistant-persona-config";
        public const string Learnings = "assistant-persona-learnings";
        public const string Stickers = "assistant-sticker-records";
        public const string StickerRemovals = "assistant-sticker-removals";
        public const string SyncMeta = "assistant-persona-sync-meta";
    }

    public static class Ambient
    {
        public const string Config = "assistant-ambient-config";
        public const string Weather = "assistant-ambient-weather-cache";
        public const string News = "assistant-ambient-news-cache";
        public const string Amap = "assistant-ambient-amap";
    }

    public static class Clawfeed
    {
        public const string Items = "clawfeed-plugin-notifications";
    }

    public static class RuntimeGuard
    {
        public const string Stats = "runtime-guard-stats";
    }

    public static class ModelUsage
    {
        public const string State = "model-usage-telemetry";
    }

    public static class Lossless
    {
        public const string Dag = "lossless-context-dag";
    }

    public static class Learnings
    {
        public const string Items = "self-improving-learnings";
    }

    public static class ProgressCards
    {
        public const string BySession = "session-progress-cards";
    }

    public static class Config
    {
        public const string Cluster = "layered-config-cluster";
    }
}
