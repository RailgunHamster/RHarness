using System.Text.Json;
using System.Diagnostics;
using System.Reflection;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class Client : Form, IMessageFilter
{
    static readonly string Product = Assembly.GetExecutingAssembly().GetName().Name!;
    static readonly string Data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Product, "Client");
    static readonly string Config = Path.Combine(Data, "server.txt");
    readonly WebView2 view = new() { Dock = DockStyle.Fill };
    readonly ToolStrip bar = new() { GripStyle = ToolStripGripStyle.Hidden, Padding = new Padding(5), BackColor = Color.White };
    readonly ToolStripTextBox address = new() { AutoSize = false, Width = 320, ToolTipText = "服务器地址" };
    readonly ToolStripLabel status = new();
    readonly ToolStripButton connectButton = new("连接");
    Uri? node;

    [STAThread]
    static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        try {
            Directory.CreateDirectory(Data);
            if (Path.GetFileNameWithoutExtension(Environment.ProcessPath!).EndsWith("-Setup", StringComparison.OrdinalIgnoreCase)) {
                if (MessageBox.Show($"安装 {Product} 到当前用户目录并创建开始菜单快捷方式？", Product, MessageBoxButtons.OKCancel) != DialogResult.OK) return;
                var exe = Path.Combine(Data, Product + ".exe");
                File.Copy(Environment.ProcessPath!, exe, true);
                dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell")!)!;
                dynamic link = shell.CreateShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Product + ".lnk"));
                link.TargetPath = exe;
                link.WorkingDirectory = Data;
                link.Save();
                Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true });
                return;
            }
            Application.Run(new Client());
        } catch (Exception ex) { MessageBox.Show(ex.Message, Product); }
    }

    Client()
    {
        Text = Product;
        Icon = Icon.ExtractAssociatedIcon(Environment.ProcessPath!);
        Size = new Size(1220, 830);
        MinimumSize = new Size(660, 480);
        StartPosition = FormStartPosition.CenterScreen;
        bar.Items.Add("← 返回", null, async (_, _) => await GoBack());
        bar.Items.Add("刷新", null, (_, _) => view.CoreWebView2?.Reload());
        bar.Items.Add(new ToolStripSeparator());
        bar.Items.Add("节点设置", null, (_, _) => ShowSettings(!address.Available));
        bar.Items.Add(address);
        connectButton.Click += (_, _) => Connect();
        bar.Items.Add(connectButton);
        ShowSettings(false);
        bar.Items.Add(status);
        address.Text = File.Exists(Config) ? File.ReadAllText(Config) : "http://127.0.0.1:" + (Product == "RTeam" ? "4328" : "4318");
        address.KeyDown += (_, e) => { if (e.KeyCode == Keys.Enter) { e.SuppressKeyPress = true; Connect(); } };
        Controls.Add(view);
        Controls.Add(bar);
        Shown += async (_, _) => {
            try {
                var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Data, "WebView"));
                await view.EnsureCoreWebView2Async(env);
                var core = view.CoreWebView2;
                core.Settings.AreHostObjectsAllowed = false;
                core.Settings.IsWebMessageEnabled = false;
                core.Settings.IsSwipeNavigationEnabled = false;
                core.Settings.IsPasswordAutosaveEnabled = false;
                core.Settings.IsGeneralAutofillEnabled = false;
                core.NavigationStarting += (_, e) => {
                    if (!SameOrigin(e.Uri)) { e.Cancel = true; if (e.IsUserInitiated) External(e.Uri); }
                    else status.Text = "正在连接…";
                };
                core.NewWindowRequested += (_, e) => { e.Handled = true; if (e.IsUserInitiated) External(e.Uri); };
                core.NavigationCompleted += (_, e) => {
                    if (e.IsSuccess && SameOrigin(core.Source)) {
                        File.WriteAllText(Config, node!.GetLeftPart(UriPartial.Authority));
                        status.Text = "";
                    } else if (e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled) status.Text = "连接失败，请检查节点后重试";
                };
                view.KeyDown += (_, e) => {
                    if (e.KeyData == (Keys.Alt | Keys.Left) || e.KeyCode == Keys.BrowserBack) {
                        e.Handled = true;
                        BeginInvoke(async () => await GoBack());
                    }
                };
                Application.AddMessageFilter(this);
                if (Product == "RTeam" && !File.Exists(Config)) {
                    var preferred = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "RHarness", "Client", "server.txt");
                    if (File.Exists(preferred)) address.Text = File.ReadAllText(preferred);
                    else {
                        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false }) { Timeout = TimeSpan.FromSeconds(4) };
                        try {
                            using var check = await http.GetAsync("http://127.0.0.1:4318/rteam/status");
                            if (check.IsSuccessStatusCode) {
                                using var result = JsonDocument.Parse(await check.Content.ReadAsStringAsync());
                                if (result.RootElement.GetProperty("product").GetString() == "RHarness") address.Text = "http://127.0.0.1:4318";
                            }
                        } catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or JsonException or KeyNotFoundException) { }
                    }
                }
                Connect();
            } catch (Exception ex) { MessageBox.Show("无法启动 WebView2，请检查 Edge WebView2 Runtime。\n" + ex.Message, Product); }
        };
        FormClosed += (_, _) => Application.RemoveMessageFilter(this);
    }

    bool SameOrigin(string uri) => Uri.TryCreate(uri, UriKind.Absolute, out var u) && node != null
        && u.UserInfo.Length == 0 && u.GetLeftPart(UriPartial.Authority) == node.GetLeftPart(UriPartial.Authority);

    static void External(string uri)
    {
        if (Uri.TryCreate(uri, UriKind.Absolute, out var u) && u.Scheme is "http" or "https" && u.UserInfo.Length == 0)
            Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true });
    }

    void ShowSettings(bool show)
    {
        address.Available = connectButton.Available = show;
        if (show) { address.Focus(); address.SelectAll(); }
        else if (node != null) address.Text = node.GetLeftPart(UriPartial.Authority);
    }

    void Connect()
    {
        if (!Uri.TryCreate(address.Text.Trim(), UriKind.Absolute, out var u) || u.Scheme is not ("http" or "https")
            || u.UserInfo.Length > 0 || u.Host.Length == 0 || u.Query.Length > 0 || u.Fragment.Length > 0 || u.AbsolutePath is not ("/" or "/rteam/" or "/rteam")) {
            ShowSettings(true);
            status.Text = "请输入 http(s)://主机:端口";
            return;
        }
        node = new Uri(u, Product == "RTeam" ? "/rteam/" : "/");
        ShowSettings(false);
        view.CoreWebView2?.Navigate(node.AbsoluteUri);
    }

    async Task GoBack()
    {
        if (view.CoreWebView2 is not { } core) return;
        if (await core.ExecuteScriptAsync("window.appBack?.() === true") == "true") return;
        if (address.Available) ShowSettings(false);
        else if (core.CanGoBack) core.GoBack();
    }

    public bool PreFilterMessage(ref Message m)
    {
        if (m.Msg == 0x020B && ((long)m.WParam >> 16) == 1 && ContainsFocus) { _ = GoBack(); return true; }
        return false;
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys key)
    {
        if (key == (Keys.Control | Keys.L)) { ShowSettings(true); return true; }
        if (key == Keys.Escape && address.Available) { ShowSettings(false); return true; }
        if (key == (Keys.Alt | Keys.Left) || key == Keys.BrowserBack) { _ = GoBack(); return true; }
        return base.ProcessCmdKey(ref msg, key);
    }
}
