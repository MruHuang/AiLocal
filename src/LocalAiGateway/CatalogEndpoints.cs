namespace LocalAiGateway;

/// <summary>模型目錄（models.json）與已安裝模型能力，供網頁介面挑選預設模型。</summary>
public static class CatalogEndpoints
{
    public static void MapCatalogEndpoints(this WebApplication app)
    {
        app.MapGet("/gateway/catalog", (HttpContext ctx) =>
        {
            ctx.Response.Headers.CacheControl = "no-cache"; // 目錄更新後要馬上生效，不讓瀏覽器沿用舊的
            var path = Path.Combine(AppContext.BaseDirectory, "models.json");
            return File.Exists(path)
                ? Results.File(path, "application/json; charset=utf-8")
                : Results.Json(new { models = Array.Empty<object>() });
        });

        // 已安裝模型 + 能力（vision / tools / thinking / embedding…）
        app.MapGet("/gateway/models", async (OllamaApi ollama, PowerControl power, CancellationToken ct) =>
        {
            if (power.IsPaused)
                return Results.Json(new { error = "AiLocal 已暫停（遊戲模式），請在伺服器本機開啟 http://localhost:8686 重新啟動" }, statusCode: 503);
            try
            {
                return Results.Ok(await ollama.ListModelsAsync(ct));
            }
            catch (HttpRequestException ex)
            {
                return Results.Json(new { error = "無法連線到 Ollama，請確認服務已啟動", detail = ex.Message }, statusCode: 502);
            }
        });
    }
}
