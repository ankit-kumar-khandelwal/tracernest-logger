using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace TracerNest.Internal;

/// <summary>AES-256-GCM payload format shared with src/security/fast-crypto.ts.</summary>
internal static class PayloadCrypto
{
    // The spelling "tracenest" is part of the wire format. Do not correct it.
    private static readonly byte[] Info = "tracenest-aead-v1"u8.ToArray();
    private static readonly byte[] LegacyInfo = "logvault-aead-v1"u8.ToArray();
    private const int SaltSize = 16, NonceSize = 12, TagSize = 16, KeySize = 32;

    public static JsonObject Encrypt(string plaintext, string masterKey)
    {
        var salt = RandomNumberGenerator.GetBytes(SaltSize);
        var nonce = RandomNumberGenerator.GetBytes(NonceSize);
        var input = Encoding.UTF8.GetBytes(plaintext);
        var output = new byte[input.Length];
        var tag = new byte[TagSize];
        using (var aes = new AesGcm(DeriveKey(masterKey, salt, Info), TagSize))
            aes.Encrypt(nonce, input, output, tag);

        return new JsonObject
        {
            ["__encrypted"] = true,
            ["encrypted"] = true,
            ["algorithm"] = "aes-256-gcm",
            ["ciphertext"] = Hex(output),
            ["iv"] = Hex(nonce),
            ["authTag"] = Hex(tag),
            ["salt"] = Hex(salt),
        };
    }

    /// <summary>Decrypts the object or compact form. Returns the input when it is not an encrypted payload.</summary>
    public static JsonNode? Decrypt(JsonNode? payload, string masterKey)
    {
        string? salt, iv, tag, cipher;
        if (payload is JsonObject o)
        {
            (salt, iv, tag, cipher) = (Text(o, "salt"), Text(o, "iv"), Text(o, "authTag"), Text(o, "ciphertext"));
        }
        else if (payload is JsonValue v && v.TryGetValue(out string? s) && s.Split('$') is { Length: 4 } parts)
        {
            (salt, iv, tag, cipher) = (parts[0], parts[1], parts[2], parts[3]);
        }
        else return payload;

        if (string.IsNullOrEmpty(salt) || string.IsNullOrEmpty(iv) || string.IsNullOrEmpty(tag) || string.IsNullOrEmpty(cipher))
            return payload;

        string plain;
        try { plain = Open(salt, iv, tag, cipher, masterKey, Info); }
        catch (AuthenticationTagMismatchException) { plain = Open(salt, iv, tag, cipher, masterKey, LegacyInfo); }

        try { return JsonNode.Parse(plain); }
        catch (JsonException) { return JsonValue.Create(plain); }
    }

    private static string Open(string salt, string iv, string tag, string cipher, string masterKey, byte[] info)
    {
        var tagBytes = Convert.FromHexString(tag);
        // Never accept a shortened tag: it would weaken authentication.
        if (tagBytes.Length != TagSize) throw new CryptographicException("Invalid authentication tag length.");
        var input = Convert.FromHexString(cipher);
        var output = new byte[input.Length];
        using var aes = new AesGcm(DeriveKey(masterKey, Convert.FromHexString(salt), info), TagSize);
        aes.Decrypt(Convert.FromHexString(iv), input, tagBytes, output);
        return Encoding.UTF8.GetString(output);
    }

    // The master key is used as UTF-8 text, even when it looks like hex.
    private static byte[] DeriveKey(string masterKey, byte[] salt, byte[] info) =>
        HKDF.DeriveKey(HashAlgorithmName.SHA256, Encoding.UTF8.GetBytes(masterKey), KeySize, salt, info);

    private static string Hex(byte[] bytes) => Convert.ToHexString(bytes).ToLowerInvariant();

    private static string? Text(JsonObject o, string name) =>
        o[name] is JsonValue v && v.TryGetValue(out string? s) ? s : null;
}
