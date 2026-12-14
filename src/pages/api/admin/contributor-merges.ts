import { catalogMergeRoutes } from '../../../lib/catalog-merge';
import { mergeContributors, previewContributorMerge, contributorMergeHistory } from '../../../lib/contributor-merge';

export const { GET, POST } = catalogMergeRoutes('Contributor', {
  preview: previewContributorMerge, merge: mergeContributors, history: contributorMergeHistory,
});
