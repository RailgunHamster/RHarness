using System.Text;
using System.Text.Json;

namespace RHarness.PluginSdk;

public sealed class InputError(string message, int status = 400) : Exception(message)
{
    public int Status { get; } = status;
}

public static class PluginHost
{
    public static void Run(string id, IReadOnlyDictionary<string, Func<JsonElement, object>> handlers)
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        string? line;
        while ((line = Console.ReadLine()) is not null)
        {
            try
            {
                using var request = JsonDocument.Parse(line);
                var root = request.RootElement;
                var method = root.GetProperty("method").GetString();
                object result;
                if (method == "describe") result = new { protocol = 1, id, methods = handlers.Keys };
                else if (method != null && handlers.TryGetValue(method, out var handler)) result = handler(root.GetProperty("params"));
                else throw new ArgumentException("Unknown method");
                Console.WriteLine(JsonSerializer.Serialize(new { result }));
            }
            catch (InputError e)
            {
                Console.WriteLine(JsonSerializer.Serialize(new { error = new { status = e.Status, message = e.Message } }));
            }
            catch (Exception error) when (error is not OutOfMemoryException)
            {
                Console.WriteLine(JsonSerializer.Serialize(new { error = error.Message }));
            }
        }
    }
}
