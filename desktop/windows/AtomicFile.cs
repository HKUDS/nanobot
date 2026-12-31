using System.Text;

namespace Nanobot.DesktopAgent;

internal static class AtomicFile
{
    public static void WriteAllText(string path, string content)
    {
        var tempPath = PrepareTempPath(path);
        try
        {
            using (var stream = new FileStream(
                tempPath,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None,
                4096,
                FileOptions.WriteThrough))
            using (var writer = new StreamWriter(stream, new UTF8Encoding(false)))
            {
                writer.Write(content);
                writer.Flush();
                stream.Flush(flushToDisk: true);
            }

            File.Move(tempPath, path, overwrite: true);
        }
        finally
        {
            File.Delete(tempPath);
        }
    }

    public static async Task WriteAllTextAsync(
        string path,
        string content,
        CancellationToken cancellationToken,
        bool overwrite)
    {
        var tempPath = PrepareTempPath(path);
        try
        {
            await using (var stream = new FileStream(
                tempPath,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None,
                4096,
                FileOptions.Asynchronous | FileOptions.WriteThrough))
            await using (var writer = new StreamWriter(stream, new UTF8Encoding(false)))
            {
                await writer.WriteAsync(content.AsMemory(), cancellationToken);
                await writer.FlushAsync(cancellationToken);
                stream.Flush(flushToDisk: true);
            }

            File.Move(tempPath, path, overwrite);
        }
        finally
        {
            File.Delete(tempPath);
        }
    }

    private static string PrepareTempPath(string path)
    {
        var fullPath = Path.GetFullPath(path);
        Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
        return fullPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
    }
}
