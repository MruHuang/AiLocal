namespace LocalAiGateway;

/// <summary>模型目錄（models.json）與已安裝模型能力，供網頁介面挑選預設模型。</summary>
public static class CatalogEndpoints
{
    public static void MapCatalogEndpoints(this WebApplication app)
    {
        app.MapGet("/gateway/catalog", () =>
        {
            var path = Path.Combine(AppContext.BaseDirectory, "models.json");
            return File.Exists(path)
                ? Results.File(path, "application/json; charset=utf-8")
                : Results.Json(new { models = Array.Empty<object>() });
        });

        // 已安裝模型 + 能力（vision / tools / thinking / embedding…）
        app.MapGet("/gateway/models", async (OllamaApi ollama, CancellationToken ct) =>
        {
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
