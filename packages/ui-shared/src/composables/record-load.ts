import type { InjectionKey, Ref } from 'vue'

/**
 * What `usePendingChanges` provides to the form's own components: true while an edit form does not hold its record yet
 * (#1260): its first load, or the load of another record the same view moved onto, has not ended. `EntityFormShell`
 * then takes no typing in the form, runs none of its actions and shows a progress line. A component outside such a
 * form injects nothing: it is never waiting.
 */
export const RECORD_LOAD_PENDING: InjectionKey<Readonly<Ref<boolean>>> = Symbol('recordLoadPending')
