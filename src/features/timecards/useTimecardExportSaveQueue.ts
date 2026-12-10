import type { TimecardExportArchiveCardRecord } from '@/features/timecards/exportViewHelpers'
import { useTimecardSaveQueue } from '@/features/timecards/useTimecardSaveQueue'
import { updateTimecardCard } from '@/services/timecards'
import type { ReadonlyRef } from '@/types/reactivity'

interface UseTimecardExportSaveQueueOptions {
  canEditWeek: ReadonlyRef<boolean>
  cards: ReadonlyRef<readonly TimecardExportArchiveCardRecord[]>
  getCurrentUserId?: () => string | null
}

export function useTimecardExportSaveQueue({
  canEditWeek,
  cards,
  getCurrentUserId,
}: UseTimecardExportSaveQueueOptions) {
  return useTimecardSaveQueue<TimecardExportArchiveCardRecord>({
    canSave: () => canEditWeek.value,
    getCards: () => cards.value,
    context: () => `${getCurrentUserId?.() ?? ''}`,
    saveCard: async (card) => {
      const startingVersion = card.editVersion
      await updateTimecardCard(
        card.archiveWeekId,
        card.id,
        card.archiveWeekStartDate,
        card,
        card.archiveBurden,
      )
      // A week-header refresh can redecorate a row before its save returns.
      const current = cards.value.find(row => row.id === card.id && row.archiveWeekId === card.archiveWeekId)
      if (current && current !== card && current.editVersion === startingVersion) {
        current.editVersion = card.editVersion
      }
    },
  })
}
