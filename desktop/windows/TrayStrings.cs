using System.Globalization;
using System.Text.Json;

namespace Nanobot.DesktopAgent;

internal sealed class TrayStrings
{
    public required string Code { get; init; }
    public required bool IsRtl { get; init; }
    public required string OpenNanobot { get; init; }
    public required string OpenInBrowser { get; init; }
    public required string StartGateway { get; init; }
    public required string StopGateway { get; init; }
    public required string RestartGateway { get; init; }
    public required string StartWithWindows { get; init; }
    public required string ReinstallBundledNanobot { get; init; }
    public required string UpdateToMain { get; init; }
    public required string Advanced { get; init; }
    public required string InstallRepairRuntime { get; init; }
    public required string RemoveOldTerminalShortcut { get; init; }
    public required string ViewLogs { get; init; }
    public required string OpenAppFolder { get; init; }
    public required string OpenDataFolder { get; init; }
    public required string QuitNanobot { get; init; }
    public required string BetaCurrentFormat { get; init; }
    public required string BetaLatestFormat { get; init; }
    public required string BetaCheckingMain { get; init; }
    public required string BetaCheckFailed { get; init; }
    public required string BetaBuildingFormat { get; init; }
    public required string Starting { get; init; }
    public required string GatewayRunning { get; init; }
    public required string GatewayStopped { get; init; }
    public required string RuntimeSetupRequired { get; init; }
    public required string StatusCheckFailed { get; init; }
    public required string TooltipSetupRequired { get; init; }
    public required string TooltipWorking { get; init; }
    public required string TooltipAttentionRequired { get; init; }
    public required string OpRestoringGateway { get; init; }
    public required string OpRestartingNanobot { get; init; }
    public required string OpOpeningNanobot { get; init; }
    public required string OpOpeningInBrowser { get; init; }
    public required string OpStoppingNanobot { get; init; }
    public required string OpStartingGateway { get; init; }
    public required string OpInstallingRuntime { get; init; }
    public required string OpReinstallingRuntime { get; init; }
    public required string OpUpdatingToMain { get; init; }
    public required string OperationCompletedFormat { get; init; }
    public required string OperationFailedFormat { get; init; }
    public required string StillRunningTitle { get; init; }
    public required string StillRunningBody { get; init; }
    public required string WaitingToQuit { get; init; }
    public required string ShutdownUnconfirmed { get; init; }
    public required string WebViewMissingMessage { get; init; }
    public required string OpenInBrowserPrompt { get; init; }
    public required string WindowOpening { get; init; }
    public required string Retry { get; init; }
    public required string WindowOpenRetry { get; init; }
    public required string WindowViewStopped { get; init; }
    public required string WindowLoadFailedFormat { get; init; }
    public required string DocumentOpen { get; init; }
    public required string DocumentReveal { get; init; }
    public required string DocumentUnavailable { get; init; }
    public required string TerminalShortcutTitle { get; init; }
    public required string TerminalShortcutRemoved { get; init; }
    public required string TerminalShortcutNotFound { get; init; }
    public required string ProgressCheckingBundledFiles { get; init; }
    public required string ProgressInstallingPython { get; init; }
    public required string ProgressUnpackingDependencies { get; init; }
    public required string ProgressInstallingNanobot { get; init; }
    public required string ProgressVerifyingInstall { get; init; }
    public required string ProgressPreparingSettings { get; init; }
    public required string ProgressReusingRuntime { get; init; }
    public required string ProgressSetupComplete { get; init; }

    private static readonly Dictionary<string, TrayStrings> Catalog = LoadCatalog();

    private static Dictionary<string, TrayStrings> LoadCatalog()
    {
        var assembly = typeof(TrayStrings).Assembly;
        var catalog = new Dictionary<string, TrayStrings>(StringComparer.OrdinalIgnoreCase);
        foreach (var name in assembly.GetManifestResourceNames().Where(n => n.StartsWith("Tray.")))
        {
            using var stream = assembly.GetManifestResourceStream(name)!;
            var strings = JsonSerializer.Deserialize<TrayStrings>(stream)!;
            catalog.Add(strings.Code, strings);
        }
        return catalog;
    }

    public static TrayStrings For(string? locale)
    {
        var tag = string.IsNullOrWhiteSpace(locale) ? CultureInfo.CurrentUICulture.Name : locale;
        var parts = tag.Trim().Replace('_', '-').ToLowerInvariant().Split('-');
        var code = parts[0] switch
        {
            "zh" when parts.ElementAtOrDefault(1) is "tw" or "hk" or "mo" or "hant" => "zh-TW",
            "zh" => "zh-CN",
            "pt" => "pt-BR",
            "iw" => "he",
            _ => parts[0]
        };
        return Catalog.GetValueOrDefault(code) ?? Catalog["en"];
    }

    public static string? ReadLocale(string json)
    {
        if (json.Length > 128) return null;
        try
        {
            using var message = JsonDocument.Parse(json);
            var root = message.RootElement;
            return root.ValueKind == JsonValueKind.Object && root.TryGetProperty("nanobotLocale", out var value)
                && value.ValueKind == JsonValueKind.String && Catalog.TryGetValue(value.GetString()!, out var strings)
                ? strings.Code : null;
        }
        catch (JsonException) { return null; }
    }

    public static string ClampNotifyIconText(string text)
    {
        var cleaned = text.ReplaceLineEndings(" ").Trim();
        return cleaned.Length <= 63 ? cleaned : cleaned[..62] + "…";
    }
}
