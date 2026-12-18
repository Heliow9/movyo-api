const { pool } = require("../db/mysql");
const { invalidateCardapioCache } = require("./vitrineController");

const reajustarPrecosCategoria = async (req, res) => {
  const { restauranteId, categoriaId } = req.params;
  const { pontosBase, produtos } = req.body ?? {};
  const maxCentavos = 999999999999;
  const idValido = (id) => typeof id === "string" && /^[a-f0-9]{24}$/i.test(id);
  if (!idValido(categoriaId) || !Number.isInteger(pontosBase) || pontosBase < 1 || pontosBase > 99999 ||
      !Array.isArray(produtos) || !produtos.length || produtos.some((item) => !idValido(item?.id) ||
        !Number.isInteger(item.centavos) || item.centavos < 0 || item.centavos > maxCentavos)) {
    return res.status(400).json({ erro: "Confira o percentual e a prévia dos preços." });
  }
  const previos = new Map(produtos.map(({ id, centavos }) => [id, centavos]));
  if (previos.size !== produtos.length) return res.status(400).json({ erro: "A prévia contém produtos repetidos." });

  try {
    const connection = await pool.getConnection();
    let resultado;
    try {
      await connection.beginTransaction();
      resultado = await apply(connection);
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }

    async function apply(connection) {
      const [[categoria]] = await connection.execute(
        "SELECT id FROM categorias_produto WHERE id = ? AND restaurante = ? FOR UPDATE", [categoriaId, restauranteId],
      );
      if (!categoria) return { status: 404, erro: "Categoria não encontrada." };
      const [atuais] = await connection.execute(
        "SELECT id, preco FROM produtos WHERE restaurante = ? AND categoria = ? FOR UPDATE", [restauranteId, categoriaId],
      );
      if (atuais.length !== previos.size || atuais.some(({ id, preco }) => previos.get(id) !== Math.round(Number(preco) * 100))) {
        return { status: 409, erro: "O catálogo mudou. Confira a nova prévia antes de confirmar." };
      }
      const calculados = atuais.map(({ id }) => {
        const anterior = previos.get(id);
        const centavos = Number((BigInt(anterior) * BigInt(10000 + pontosBase) + 5000n) / 10000n);
        return { id, anterior, centavos };
      });
      if (calculados.some(({ centavos }) => centavos > maxCentavos)) {
        return { status: 400, erro: "O reajuste ultrapassa o valor máximo de um produto." };
      }
      const alterados = calculados.filter(({ anterior, centavos }) => anterior !== centavos);
      for (const { id, centavos } of alterados) {
        await connection.execute("UPDATE produtos SET preco = ?, updated_at = ? WHERE id = ? AND restaurante = ?", [centavos / 100, new Date(), id, restauranteId]);
      }
      return { alterados: alterados.length };
    }
    if (resultado.erro) return res.status(resultado.status).json({ erro: resultado.erro });
    if (resultado.alterados) invalidateCardapioCache();
    return res.json(resultado);
  } catch (error) {
    console.error("Erro ao reajustar preços da categoria:", error);
    return res.status(500).json({ erro: "Não foi possível reajustar os preços da categoria." });
  }
};

module.exports = reajustarPrecosCategoria;
