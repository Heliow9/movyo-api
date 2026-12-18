// The caller authenticates each store connection and binds it to one restaurant and generation.
// Once this process fences the store, failures leave it fenced until the cloud responds.
async function replicateStoreOperations({ journal, upstream, scope }) {
  if (scope.writer === "cloud") throw new TypeError("A sincronização exige um servidor de loja.");
  for (const operation of await journal.pending(scope)) {
    const acknowledgement = await upstream.receive(operation);
    if (acknowledgement.sequence !== operation.sequence || acknowledgement.operationId !== operation.operationId) {
      throw new Error("A nuvem confirmou uma operação diferente.");
    }
    await journal.confirm(scope, operation.sequence);
  }
  return journal.authority(scope.restaurantId);
}

async function recoverCloudWriter({ journal, upstream, scope }) {
  if (scope.writer === "cloud") throw new TypeError("A recuperação exige um servidor de loja.");

  let state = await journal.authority(scope.restaurantId);
  if (state.holder === scope.writer && state.generation === scope.generation) {
    const localState = await replicateStoreOperations({ journal, upstream, scope });
    const remoteState = await upstream.ready(scope, localState.sequence);
    if (remoteState.holder !== scope.writer || remoteState.generation !== scope.generation ||
        remoteState.sequence !== localState.sequence) {
      throw new Error("A nuvem ainda não recebeu o estado atual da loja.");
    }
    state = await journal.handoff(scope, "cloud", localState.sequence);
  }

  if (state.holder !== "cloud" || state.generation !== scope.generation + 1) {
    throw new Error("A geração atual não pertence à transferência da loja.");
  }

  const upstreamState = await upstream.finish(scope, state.sequence);
  if (upstreamState.holder !== state.holder || upstreamState.generation !== state.generation ||
      upstreamState.sequence < state.sequence) {
    throw new Error("A nuvem não confirmou a geração que recebeu da loja.");
  }
  return upstreamState;
}

module.exports = { recoverCloudWriter, replicateStoreOperations };
