// =============================================================================
// ITenantContext.cs — Tenant resolvido para a requisição atual (scoped).
// Valor padrão é o tenant-zero (schema "public") — se por algum motivo o
// TenantResolutionMiddleware não rodar antes de algo pedir o AppDbContext
// (ex: um hosted service fora do pipeline HTTP), o comportamento cai pro
// mesmo schema usado hoje, em vez de falhar ou vazar pra um schema errado.
// =============================================================================

namespace CardGameStore.Multitenancy;

public static class TenantConstants
{
    /// <summary>Tenant fixo usado enquanto não há resolução por subdomínio (sem DNS
    /// wildcard ainda, ou acesso direto por IP/domínio raiz) — aponta pro schema
    /// "public", preservando o comportamento single-tenant atual.</summary>
    public static readonly Guid TenantZeroId = Guid.Empty;
    public const string TenantZeroSchema = "public";

    /// <summary>Nome da claim JWT que carrega o Id do tenant (não o schema — não
    /// invalida tokens se o tenant for renomeado).</summary>
    public const string TenantIdClaimType = "tenant_id";
}

public interface ITenantContext
{
    Guid TenantId { get; }
    string SchemaName { get; }
    /// <summary>Módulos pagos habilitados pro tenant resolvido (ex: "fiscal") — ver
    /// RequireModuleAttribute. Default preserva o módulo fiscal pra qualquer código
    /// que rode fora do pipeline HTTP normal (mesmo espírito do resto desta classe).</summary>
    string[] EnabledModules { get; }
    /// <summary>True assim que <see cref="Set"/> é chamado nesta instância — inclusive pra
    /// tenant-zero explícito. Usado pelo <see cref="TenantConnectionInterceptor"/> pra
    /// detectar (fail-fast) um scope que nunca chamou Set() antes de abrir conexão —
    /// todo caminho legítimo do código (middleware, background services, scopes manuais)
    /// já chama Set() sempre, mesmo pra tenant-zero; um scope que abre conexão sem isso
    /// é bug de verdade, não uso intencional do default.</summary>
    bool IsExplicitlySet { get; }
    void Set(Guid tenantId, string schemaName, string[] enabledModules);
}

public class TenantContext : ITenantContext
{
    /// <summary>Chave geral do fiscal (Fiscal:Enabled, env FISCAL_ENABLED no compose).
    /// Ausente = ligado.</summary>
    public static bool FiscalLigado(IConfiguration? configuration) =>
        configuration?.GetValue("Fiscal:Enabled", true) ?? true;

    private readonly bool _fiscalLigado;

    public TenantContext(IConfiguration? configuration = null)
    {
        _fiscalLigado = FiscalLigado(configuration);
        EnabledModules = SemFiscalSeDesligado(["fiscal"]);
    }

    public Guid TenantId { get; private set; } = TenantConstants.TenantZeroId;
    public string SchemaName { get; private set; } = TenantConstants.TenantZeroSchema;
    public string[] EnabledModules { get; private set; }
    public bool IsExplicitlySet { get; private set; }

    public void Set(Guid tenantId, string schemaName, string[] enabledModules)
    {
        TenantId = tenantId;
        SchemaName = schemaName;
        EnabledModules = SemFiscalSeDesligado(enabledModules);
        IsExplicitlySet = true;
    }

    // Todo caminho (request, hub, job, scope manual) passa por Set(), então filtrar
    // aqui desliga o fiscal em todas as lojas sem alterar o que está no catálogo:
    // religar a chave devolve o módulo a quem já o tinha.
    private string[] SemFiscalSeDesligado(string[] modulos) =>
        _fiscalLigado
            ? modulos
            : modulos.Where(m => !m.Equals("fiscal", StringComparison.OrdinalIgnoreCase)).ToArray();
}
