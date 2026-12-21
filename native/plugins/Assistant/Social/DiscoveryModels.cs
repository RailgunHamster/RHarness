using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using RHarness.PluginSdk;

// The owner already refreshes the DSH/Ollama catalogue. Never forward endpoints, tokens or account metadata.
internal static class DiscoveryModels
{
    private static bool Allowed(string? provider,string? model) =>
        provider is { Length: >0 and <=100 } && model is { Length: >0 and <=180 } &&
        provider is not ("human" or "cursor" or "antigravity" or "codex" or "codex-cli" or "claude" or "claude-cli" or "openai-codex") &&
        Regex.IsMatch(provider,@"\A[\w.-]+\z") && Regex.IsMatch(model,@"\A[\w.:/+ -]+\z") &&
        !model.Contains("://") && !NewsScan.IsSensitive(provider) && !NewsScan.IsSensitive(model);
    internal static ModelChoice[] Catalog(string directory)
    {
        try
        {
            using var stream = new FileStream(Path.Combine(directory,"model-catalog-cache.json"),FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete);
            if(stream.Length > 4*1024*1024)return [];
            using var doc=JsonDocument.Parse(stream);
            if(doc.RootElement.Field("catalogVersion").GetInt32()!=3)return [];
            var choices=new HashSet<ModelChoice>();
            foreach(var group in doc.RootElement.Field("groups").EnumerateArray())
            {
                var provider=group.Text("id");
                foreach(var item in group.Field("models").EnumerateArray())
                {
                    var model=item.Text("id");
                    if(Allowed(provider,model))choices.Add(new(provider!,model!,null));
                }
            }
            return choices.OrderBy(m=>m.provider).ThenBy(m=>m.model).Take(500).ToArray();
        }
        catch(Exception e) when(e is IOException or JsonException or InvalidOperationException or FormatException or UnauthorizedAccessException){return [];}
    }
    internal static void Normalize(JsonElement raw,JsonObject config)
    {
        var value=raw.Field("model");
        if(value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)return;
        if(value.ValueKind!=JsonValueKind.Object || value.EnumerateObject().Any(p=>p.Name is not ("provider" or "model")) ||
            !Allowed(value.Text("provider"),value.Text("model")))throw new InputError("请选择执行节点已配置的模型");
        config["model"]=new JsonObject{["provider"]=value.Text("provider"),["model"]=value.Text("model")};
    }
    internal static ModelChoice? Fixed(JsonObject cfg) => cfg["model"] is JsonObject v
        ? new ModelChoice((string)v["provider"]!,(string)v["model"]!,null) : null;
    internal static void Validate(string directory,JsonObject old,JsonObject next)
    {
        if (Fixed(next) is { } selected && selected!=Fixed(old) && !Catalog(directory).Contains(selected))
            throw new InputError("执行节点没有此模型，请重新打开配置后选择",409);
    }
}
