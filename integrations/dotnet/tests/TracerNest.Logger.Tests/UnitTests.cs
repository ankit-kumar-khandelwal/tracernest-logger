using System.Security.Cryptography;
using System.Text.Json.Nodes;
using TracerNest.Internal;

namespace TracerNest.Tests;

public class UnitTests
{
    private static readonly JsonObject Fixture = JsonNode.Parse(File.ReadAllText("node-payload.json"))!.AsObject();
    private static string NodeKey => Fixture["key"]!.ToString();

    [Fact]
    public void Decrypts_payloads_written_by_the_Node_package()
    {
        var value = PayloadCrypto.Decrypt(Fixture["payload"], NodeKey)!;
        Assert.Equal(42, (int)value["orderId"]!);
        Assert.Equal("Zoë ₹", value["name"]!.ToString());
        Assert.Equal("plain text", PayloadCrypto.Decrypt(Fixture["compact"], NodeKey)!.ToString());
    }

    [Fact]
    public void Encrypted_payload_has_the_Node_shape_and_round_trips()
    {
        var p = PayloadCrypto.Encrypt("""{"a":1}""", NodeKey);
        Assert.Equal(Fixture["payload"]!.AsObject().Select(x => x.Key).Order(), p.Select(x => x.Key).Order());
        Assert.Equal((32, 24, 32), (p["salt"]!.ToString().Length, p["iv"]!.ToString().Length, p["authTag"]!.ToString().Length));
        Assert.Equal(1, (int)PayloadCrypto.Decrypt(p, NodeKey)!["a"]!);
        // Lets a maintainer feed the output to the Node implementation.
        if (Environment.GetEnvironmentVariable("TRACERNEST_COMPAT_OUT") is { Length: > 0 } path)
            File.WriteAllText(path, new JsonObject { ["key"] = NodeKey, ["payload"] = p }.ToJsonString());
    }

    [Fact]
    public void Rejects_tampering_wrong_keys_and_short_tags()
    {
        var p = PayloadCrypto.Encrypt("secret", NodeKey);
        Assert.ThrowsAny<CryptographicException>(() => PayloadCrypto.Decrypt(p, "another-key-of-16+"));
        var cut = p.DeepClone();
        cut["authTag"] = p["authTag"]!.ToString()[..24];
        Assert.ThrowsAny<CryptographicException>(() => PayloadCrypto.Decrypt(cut, NodeKey));
        p["ciphertext"] = "00" + p["ciphertext"]!.ToString()[2..];
        Assert.ThrowsAny<CryptographicException>(() => PayloadCrypto.Decrypt(p, NodeKey));
    }

    [Theory]
    [InlineData("Authorization: Bearer abc.def-123456", "abc.def")]
    [InlineData("""{"password":"hunter2"}""", "hunter2")]
    [InlineData("""{"refresh_token":"a\"b-hunter2"}""", "hunter2")]
    [InlineData("login password=hunter2 ok", "hunter2")]
    [InlineData("key sk-abcdefghijklmnopqrstuvwx", "abcdefghij")]
    [InlineData("card 4111 1111 1111 1111 used", "4111 1111")]
    public void Redacts_secrets_in_text(string input, string secret) =>
        Assert.DoesNotContain(secret, new Redactor(new()).Text(input));

    [Fact]
    public void Redacts_query_values_and_keeps_the_rest()
    {
        var url = new Redactor(new()).Url("/cb", "?code=abc&page=2&access_token=xyz&q=a%20b");
        Assert.Equal("/cb?code=[REDACTED]&page=2&access_token=[REDACTED]&q=a%20b", url);
    }

    [Fact]
    public void Redacts_nested_json_fields()
    {
        var options = new TracerNestOptions();
        options.SensitiveFields.Add("iban");
        var node = new Redactor(options).Json(JsonNode.Parse("""{"user":{"Password":"x1","name":"Ann"},"list":[{"IBAN":"x2"}],"token":{"a":"x3"}}"""))!;
        Assert.DoesNotContain("x1", node.ToJsonString());
        Assert.DoesNotContain("x2", node.ToJsonString());
        Assert.DoesNotContain("x3", node.ToJsonString());
        Assert.Equal("Ann", node["user"]!["name"]!.ToString());
    }

    [Fact]
    public void Login_limiter_blocks_the_sixth_attempt()
    {
        var limiter = new LoginLimiter();
        for (var i = 0; i < 5; i++) Assert.Null(limiter.Consume("ip"));
        Assert.NotNull(limiter.Consume("ip"));
        Assert.Null(limiter.Consume("other"));
    }

    [Theory]
    [InlineData("/")]
    [InlineData("/a/{b}")]
    public void Rejects_unsafe_base_paths(string path) =>
        Assert.Throws<ArgumentException>(() => new TracerNestOptions { BasePath = path }.Validate());
}
