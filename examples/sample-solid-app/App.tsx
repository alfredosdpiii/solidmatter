import {
  action,
  createEffect,
  createMemo,
  createRenderEffect,
  createSignal,
  createStore,
  isPending,
  latest,
  reconcile,
} from "@solidjs/signals";

interface ProfileData {
  id: number;
  name: string;
}

export function ProfileDashboard(props: { initialId: number }) {
  const [selectedId, setSelectedId] = createSignal(props.initialId);
  const [auditCount, setAuditCount] = createSignal(0);
  const [profileStore, setProfileStore] = createStore<{ current: ProfileData }>({
    current: { id: props.initialId, name: "Initial" },
  });

  const profile = createMemo(async () => {
    const id = selectedId();
    const res = await fetch(`/api/profiles/${id}`);
    return (await res.json()) as ProfileData;
  });

  // Intentional HAZARD-D42: local try/catch around a reactive async read.
  const safeName = createMemo(() => {
    try {
      return profile().name;
    } catch {
      return "fallback";
    }
  });

  // Intentional HAZARD-D25: mixes isPending()/latest() with plain reactive reads in one effect.
  createRenderEffect(
    () => ({
      pending: isPending(() => profile()),
      aheadId: latest(() => selectedId()),
      renderedName: safeName(),
    }),
    (view) => {
      void view;
    }
  );

  // Intentional HAZARD-EFFECT-WRITE: unguarded signal write inside createEffect.
  createEffect(
    () => selectedId(),
    (id) => {
      setAuditCount(id + 1);
    }
  );

  // Intentional HAZARD-RECONCILE-RAW: reconciling with a raw store reference.
  const syncProfile = action(function* (nextId: number) {
    setSelectedId(nextId);
    yield Promise.resolve();
    const cached = profileStore;
    setProfileStore(reconcile(cached));
  });

  return {
    selectedId,
    auditCount,
    safeName,
    syncProfile,
  };
}
