import { computed, reactive, ref, watch } from 'vue'
import {
  decorateTimecardExportArchiveCards,
  getNextTimecardExportSortIndex,
  getTimecardExportWeekBurden,
  mergeTimecardExportRemoteArchiveCardsWithLocalState,
  type TimecardExportArchiveCardRecord,
} from '@/features/timecards/exportViewHelpers'
import { clearRecord } from '@/features/timecards/stateMapHelpers'
import { loadArchiveWeekCards } from '@/services/timecards'
import type { JobRecord, TimecardCardRecord, TimecardWeekRecord } from '@/types/domain'
import type { ReadonlyRef } from '@/types/reactivity'

interface UseTimecardExportArchiveCardsOptions {
  defaultBurden: number
  filteredWeeks: ReadonlyRef<TimecardWeekRecord[]>
  getJobs: () => readonly JobRecord[]
  getPendingStateMaps: () => ReadonlyArray<Readonly<Record<string, boolean>>>
  onCardsChanged?: (cards: TimecardExportArchiveCardRecord[]) => void
  onError: (error: unknown, week: TimecardWeekRecord) => void
}

export function useTimecardExportArchiveCards(options: UseTimecardExportArchiveCardsOptions) {
  const cards = ref<TimecardExportArchiveCardRecord[]>([])
  const cardsLoading = ref(false)
  const cardsByWeekId = reactive<Record<string, TimecardExportArchiveCardRecord[]>>({})
  const pendingCardWeekIds = reactive<Record<string, boolean>>({})
  const cardReads = new Map<string, () => void>()
  const completedVersions = reactive(new Map<string, string>())
  const failedWeeks = reactive(new Set<string>())
  const allWeeksReady = computed(() => {
    const weeks = options.filteredWeeks.value
    const selected = new Set(weeks.map(week => week.id))
    return weeks.every(week => completedVersions.get(week.id) === weekVersion(week))
      && cards.value.every(card => selected.has(card.archiveWeekId))
  })
  const loadedVersions = new Map<string, string>()
  function weekVersion(week: TimecardWeekRecord) {
    return JSON.stringify([week.updatedAt, week.employeeCardCount, week.weekStartDate])
  }
  let cardsChangedHandler = options.onCardsChanged ?? (() => {})

  function getWeekBurden(week: TimecardWeekRecord) {
    return getTimecardExportWeekBurden(week, options.getJobs(), options.defaultBurden)
  }

  function decorateArchiveCards(week: TimecardWeekRecord, nextCards: readonly TimecardCardRecord[]) {
    return decorateTimecardExportArchiveCards(week, nextCards, getWeekBurden(week))
  }

  function rebuildArchiveCards() {
    cards.value = options.filteredWeeks.value.flatMap((week) => cardsByWeekId[week.id] ?? [])
    cardsChangedHandler(cards.value)
  }

  function setCardsChangedHandler(handler: (cards: TimecardExportArchiveCardRecord[]) => void) {
    cardsChangedHandler = handler
  }

  function syncCardsLoadingState() {
    cardsLoading.value = Object.keys(pendingCardWeekIds).length > 0
  }

  function stopCardsSubscription(weekId?: string) {
    if (weekId) {
      cardReads.get(weekId)?.()
      cardReads.delete(weekId)
      completedVersions.delete(weekId)
      failedWeeks.delete(weekId)
      loadedVersions.delete(weekId)
      delete cardsByWeekId[weekId]
      delete pendingCardWeekIds[weekId]
      return
    }

    cardReads.forEach((stop) => stop())
    cardReads.clear()
    completedVersions.clear()
    failedWeeks.clear()
    loadedVersions.clear()
    clearRecord(cardsByWeekId)
    clearRecord(pendingCardWeekIds)
  }

  function mergeRemoteArchiveCardsWithLocalState(weekId: string, nextCards: TimecardExportArchiveCardRecord[]) {
    return mergeTimecardExportRemoteArchiveCardsWithLocalState(
      nextCards,
      cardsByWeekId[weekId] ?? [],
      options.getPendingStateMaps(),
    )
  }

  function syncCardsForFilteredWeeks() {
    const targetWeeks = options.filteredWeeks.value
    const targetWeekIds = new Set(targetWeeks.map((week) => week.id))

    Array.from(cardReads.keys()).forEach((weekId) => {
      if (!targetWeekIds.has(weekId)) {
        stopCardsSubscription(weekId)
      }
    })

    if (!targetWeeks.length) {
      cards.value = []
      cardsChangedHandler([])
      syncCardsLoadingState()
      return
    }

    targetWeeks.forEach((week) => {
      const version = weekVersion(week)
      if (cardReads.has(week.id) && loadedVersions.get(week.id) === version) {
        const currentCards = cardsByWeekId[week.id]
        if (currentCards) {
          cardsByWeekId[week.id] = decorateArchiveCards(week, currentCards)
        }
        return
      }

      cardReads.get(week.id)?.()
      completedVersions.delete(week.id)
      failedWeeks.delete(week.id)
      loadedVersions.set(week.id, version)
      pendingCardWeekIds[week.id] = true
      const stop = loadArchiveWeekCards(
        week.id,
        week.weekStartDate,
        getWeekBurden(week),
        (nextCards) => {
          cardsByWeekId[week.id] = mergeRemoteArchiveCardsWithLocalState(
            week.id,
            decorateArchiveCards(week, nextCards),
          )
          delete pendingCardWeekIds[week.id]
          completedVersions.set(week.id, version)
          rebuildArchiveCards()
          syncCardsLoadingState()
        },
        (error) => {
          delete pendingCardWeekIds[week.id]
          syncCardsLoadingState()
          failedWeeks.add(week.id)
          options.onError(error, week)
        },
      )

      cardReads.set(week.id, stop)
    })

    rebuildArchiveCards()
    syncCardsLoadingState()
  }

  // A payroll edit updates the week header. Refresh that week without resetting open editors.
  watch(() => options.filteredWeeks.value.map(week => [week.id, weekVersion(week)] as const),
    (versions) => {
      if (versions.some(([id, version]) => loadedVersions.has(id) && loadedVersions.get(id) !== version)) {
        syncCardsForFilteredWeeks()
      }
    },
  )

  function retryFailedWeeks() {
    for (const id of failedWeeks) loadedVersions.delete(id)
    syncCardsForFilteredWeeks()
  }

  function redecorateLoadedCards() {
    Object.keys(cardsByWeekId).forEach((weekId) => {
      const week = options.filteredWeeks.value.find((entry) => entry.id === weekId)
      const currentCards = cardsByWeekId[weekId]
      if (!week || !currentCards) return
      cardsByWeekId[weekId] = decorateArchiveCards(week, currentCards)
    })

    rebuildArchiveCards()
  }

  function deleteWeekCache(weekId: string) {
    stopCardsSubscription(weekId)
    rebuildArchiveCards()
    syncCardsLoadingState()
  }

  function getNextSortIndexForWeek(weekId: string) {
    return getNextTimecardExportSortIndex(cardsByWeekId[weekId] ?? [])
  }

  return {
    cards,
    cardsByWeekId,
    allWeeksReady,
    failedWeeks,
    retryFailedWeeks,
    cardsLoading,
    deleteWeekCache,
    getNextSortIndexForWeek,
    rebuildArchiveCards,
    redecorateLoadedCards,
    setCardsChangedHandler,
    stopCardsSubscription,
    syncCardsForFilteredWeeks,
  }
}
