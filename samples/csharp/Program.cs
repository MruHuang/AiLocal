// AiLocal C# 呼叫範例
// 執行：dotnet run -- http://localhost:8686 <API_KEY>
using System.ClientModel;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using OpenAI;
using OpenAI.Chat;

var server = args.Length > 0 ? args[0].TrimEnd('/') : "http://localhost:8686";
var apiKey = args.Length > 1 ? args[1] : "local"; // 伺服器本機可隨意填
const string model = "qwen3.5:9b"; // models.json 的主力模型

Console.OutputEncoding = Encoding.UTF8;

// ── 方式一：官方 OpenAI SDK（NuGet: OpenAI），只要把 Endpoint 指到 AiLocal ──
var client = new ChatClient(model, new ApiKeyCredential(apiKey),
    new OpenAIClientOptions { Endpoint = new Uri($"{server}/v1"), NetworkTimeout = TimeSpan.FromMinutes(10) });

Console.WriteLine("=== OpenAI SDK 串流 ===");
var messages = new List<ChatMessage>
{
    new SystemChatMessage("你是資深 .NET 工程師，請用繁體中文回答。"),
    new UserChatMessage("用 C# 寫一個擴充方法，把 DataTable 轉成 List<T>。")
};
await foreach (var update in client.CompleteChatStreamingAsync(messages))
{
    foreach (var part in update.ContentUpdate) Console.Write(part.Text);
}
Console.WriteLine();

// ── 方式二：只用 HttpClient（不需任何套件，適合舊專案 / .NET Framework 4.x 改寫） ──
Console.WriteLine("\n=== HttpClient 非串流 ===");
using var http = new HttpClient { BaseAddress = new Uri(server + "/"), Timeout = TimeSpan.FromMinutes(10) };
http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);

var body = JsonSerializer.Serialize(new
{
    model,
    stream = false,
    temperature = 0.2,
    messages = new object[]
    {
        new { role = "system", content = "請用繁體中文回答。" },
        new { role = "user", content = "SQL Server 中 NOLOCK 有什麼風險？用三點說明。" }
    }
});
using var res = await http.PostAsync("v1/chat/completions", new StringContent(body, Encoding.UTF8, "application/json"));
res.EnsureSuccessStatusCode();
using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
Console.WriteLine(doc.RootElement.GetProperty("choices")[0].GetProperty("message").GetProperty("content").GetString());
