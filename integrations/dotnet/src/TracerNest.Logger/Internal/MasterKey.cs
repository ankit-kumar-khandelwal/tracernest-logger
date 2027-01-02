namespace TracerNest.Internal;

internal sealed class MasterKey(TracerNestOptions options, SqliteStore store)
{
    private readonly Lazy<string> _value = new(() => options.EncryptionKey ?? LoadOrCreate(Path.Combine(store.Directory, ".master.key")));

    public string Value => _value.Value;

    private static string LoadOrCreate(string path)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        if (!File.Exists(path))
        {
            var create = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write };
            if (!OperatingSystem.IsWindows()) create.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            try
            {
                using var writer = new StreamWriter(path, create);
                writer.Write(Json.RandomHex(32));
            }
            catch (IOException) when (File.Exists(path)) { } // Another process created it first.
        }
        var key = File.ReadAllText(path).Trim();
        // Replacing a damaged key would make existing payloads permanently unreadable, so stop instead.
        return key.Length >= 16 ? key : throw new InvalidOperationException($"TracerNest key file '{path}' is empty or damaged.");
    }
}
