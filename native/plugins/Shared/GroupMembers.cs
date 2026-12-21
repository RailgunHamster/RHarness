using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

internal static class GroupMembers
{
    private static byte[] Bytes(string value) => Convert.FromBase64String(value.Replace('-', '+').Replace('_', '/').PadRight((value.Length + 3) / 4 * 4, '='));
    private static string Required(JsonNode? obj, string key) => (string?)obj?[key] ?? throw new InvalidDataException("Incomplete group proof");
    private static JsonObject Claim(JsonNode? signed)
    {
        var payload = Bytes(Required(signed, "payload"));
        var claim = JsonNode.Parse(payload)?.AsObject() ?? throw new InvalidDataException("Invalid group proof");
        using var key = ECDsa.Create();
        var der = Bytes(Required(claim, "issuerPublicKeyB64"));
        key.ImportSubjectPublicKeyInfo(der, out var read);
        byte[] message = [.. Encoding.UTF8.GetBytes("RHarness-Group-v1\0"), .. payload];
        if (read != der.Length || !key.VerifyData(message, Bytes(Required(signed, "signature")), HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence))
            throw new InvalidDataException("Invalid group signature");
        if (Required(claim, "deviceId") != Convert.ToHexStringLower(SHA256.HashData(Bytes(Required(claim, "publicKeyB64")))))
            throw new InvalidDataException("Invalid group identity");
        return claim;
    }
    internal static List<JsonObject> Verify(JsonNode? packet) => Verify(packet, out _);
    internal static List<JsonObject> Verify(JsonNode? packet, out JsonObject? selection)
    {
        selection = null;
        if (packet == null) return [];
        var group = Required(packet, "groupId");
        var root = Claim(packet["root"]);
        selection = root["discovery"]?.AsObject();
        var issuer = Required(root, "publicKeyB64");
        if (root["kind"]?.ToString() != "root" || Required(root, "groupId") != group || Required(root, "issuerPublicKeyB64") != issuer)
            throw new InvalidDataException("Invalid group root");
        var members = (packet["members"] as JsonArray ?? throw new InvalidDataException("Missing group members")).Select(Claim).ToList();
        var devices = new HashSet<string>();
        foreach (var m in members)
            if (Required(m, "groupId") != group || Required(m, "kind") != "member" || !devices.Add(Required(m, "deviceId")))
                throw new InvalidDataException("Invalid group member");
        var issuers = new HashSet<string> { issuer };
        int before;
        do
        {
            before = issuers.Count;
            foreach (var m in members)
                if ((bool?)m["canInvite"] == true && issuers.Contains(Required(m, "issuerPublicKeyB64"))) issuers.Add(Required(m, "publicKeyB64"));
        } while (before != issuers.Count);
        if (members.Any(m => !issuers.Contains(Required(m, "issuerPublicKeyB64")))) throw new InvalidDataException("Unknown group issuer");
        return members;
    }
}
