using CardGameStore.Multitenancy;
using Microsoft.Extensions.Configuration;

namespace CardGameStore.Tests.Multitenancy;

public class FiscalDesligadoTests
{
    private static TenantContext Criar(string? valor) =>
        new(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["Fiscal:Enabled"] = valor })
            .Build());

    [Fact]
    public void Desligado_TiraSoOFiscalDaLoja_SemAlterarOCatalogo()
    {
        string[] doCatalogo = ["Fiscal", "estoque", "contador"];
        var tenant = Criar("false");
        tenant.EnabledModules.Should().BeEmpty("o default também não pode ligar o fiscal");

        tenant.Set(Guid.NewGuid(), "tenant_loja", doCatalogo);

        tenant.EnabledModules.Should().Equal("estoque", "contador");
        doCatalogo.Should().Contain("Fiscal");
    }

    [Theory]
    [InlineData("true")]
    [InlineData(null)]
    public void LigadoOuAusente_MantemOFiscal(string? valor)
    {
        var tenant = Criar(valor);
        tenant.Set(Guid.NewGuid(), "tenant_loja", ["fiscal", "estoque"]);
        tenant.EnabledModules.Should().Equal("fiscal", "estoque");
    }
}
