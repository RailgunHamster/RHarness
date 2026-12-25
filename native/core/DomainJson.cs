using System.Text.Json;
using System.Text.Json.Serialization;

namespace RHarness.Core;

/// <summary>Strength serializes as "explicit" / "inferred", matching the stored TypeScript JSON.</summary>
public sealed class StrengthJsonConverter : JsonConverter<Strength>
{
    public override Strength Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType == JsonTokenType.String)
            return reader.GetString() == "explicit" ? Strength.Explicit : Strength.Inferred;
        if (reader.TokenType == JsonTokenType.Number && reader.TryGetInt32(out var number))
            return number == (int)Strength.Explicit ? Strength.Explicit : Strength.Inferred;
        throw new JsonException("Expected an explicit/inferred strength");
    }

    public override void Write(Utf8JsonWriter writer, Strength value, JsonSerializerOptions options)
        => writer.WriteStringValue(value == Strength.Explicit ? "explicit" : "inferred");
}

/// <summary>ReplyStatus serializes as "pending" / "sent" / "dropped".</summary>
public sealed class ReplyStatusJsonConverter : JsonConverter<ReplyStatus>
{
    public override ReplyStatus Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        => reader.TokenType == JsonTokenType.String ? ReplyStatusText.Parse(reader.GetString()) : ReplyStatus.Pending;

    public override void Write(Utf8JsonWriter writer, ReplyStatus value, JsonSerializerOptions options)
        => writer.WriteStringValue(value.AsText());
}

/// <summary>
/// TicketInput is a discriminated union in the TypeScript model: only the fields of its kind are stored, and a trigger
/// input distinguishes an unrecorded readAt (absent, HasReadAt = false) from an explicit null (delivered, not yet read).
/// </summary>
public sealed class TicketInputJsonConverter : JsonConverter<TicketInput>
{
    public override TicketInput Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        using var document = JsonDocument.ParseValue(ref reader);
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object) throw new JsonException("TicketInput must be an object");
        string Required(string name) => root.TryGetProperty(name, out var element) && element.ValueKind == JsonValueKind.String
            ? element.GetString()! : "";
        string? Optional(string name) => root.TryGetProperty(name, out var element) && element.ValueKind == JsonValueKind.String
            ? element.GetString() : null;
        bool OptionalTrue(string name) => root.TryGetProperty(name, out var element) && element.ValueKind == JsonValueKind.True;
        var input = new TicketInput { Id = Required("id"), Kind = Required("kind"), At = Required("at") };
        switch (input.Kind)
        {
            case "trigger":
                input.TriggerId = Optional("triggerId");
                input.Note = Optional("note");
                input.Human = OptionalTrue("human");
                input.Context = OptionalTrue("context");
                if (root.TryGetProperty("readAt", out var readAt))
                {
                    input.HasReadAt = true;
                    input.ReadAt = readAt.ValueKind == JsonValueKind.String ? readAt.GetString() : null;
                }
                input.DeliveredTo = Optional("deliveredTo");
                input.DeliveredAt = Optional("deliveredAt");
                break;
            case "policy-changed":
                input.From = Optional("from");
                input.To = Optional("to");
                if (root.TryGetProperty("effect", out var effect) && effect.ValueKind == JsonValueKind.Object)
                    input.Effect = JsonSerializer.Deserialize<PolicyEffect>(effect.GetRawText(), options);
                break;
            case "reopen":
                input.DecisionId = Optional("decisionId");
                break;
            case "resumed":
                input.TriggerId = Optional("triggerId");
                break;
            case "text":
            case "note":
                input.Text = Optional("text");
                break;
        }
        return input;
    }

    public override void Write(Utf8JsonWriter writer, TicketInput value, JsonSerializerOptions options)
    {
        writer.WriteStartObject();
        writer.WriteString("id", value.Id);
        writer.WriteString("kind", value.Kind);
        switch (value.Kind)
        {
            case "trigger":
                writer.WriteString("triggerId", value.TriggerId);
                writer.WriteString("at", value.At);
                if (value.Human) writer.WriteBoolean("human", true);
                if (value.Context) writer.WriteBoolean("context", true);
                if (!string.IsNullOrEmpty(value.Note)) writer.WriteString("note", value.Note);
                if (value.HasReadAt)
                {
                    if (value.ReadAt is null) writer.WriteNull("readAt");
                    else writer.WriteString("readAt", value.ReadAt);
                }
                if (value.DeliveredTo is not null) writer.WriteString("deliveredTo", value.DeliveredTo);
                if (value.DeliveredAt is not null) writer.WriteString("deliveredAt", value.DeliveredAt);
                break;
            case "policy-changed":
                if (value.From is not null) writer.WriteString("from", value.From);
                if (value.To is not null) writer.WriteString("to", value.To);
                writer.WriteString("at", value.At);
                if (value.Effect is not null)
                {
                    writer.WritePropertyName("effect");
                    JsonSerializer.Serialize(writer, value.Effect, options);
                }
                break;
            case "reopen":
                if (value.DecisionId is not null) writer.WriteString("decisionId", value.DecisionId);
                writer.WriteString("at", value.At);
                break;
            case "resumed":
                if (value.TriggerId is not null) writer.WriteString("triggerId", value.TriggerId);
                writer.WriteString("at", value.At);
                break;
            case "text":
            case "note":
                if (value.Text is not null) writer.WriteString("text", value.Text);
                writer.WriteString("at", value.At);
                break;
            default:
                writer.WriteString("at", value.At);
                break;
        }
        writer.WriteEndObject();
    }
}
