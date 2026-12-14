import { catalogMergeRoutes } from '../../../lib/catalog-merge';
import { mergeEditions, previewEditionMerge, editionMergeHistory } from '../../../lib/edition-merge';

export const { GET, POST } = catalogMergeRoutes('Edition', {
  preview: previewEditionMerge, merge: mergeEditions, history: editionMergeHistory,
});
