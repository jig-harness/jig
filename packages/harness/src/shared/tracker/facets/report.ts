/** The adapter's own part of `facetStores`, reported to `withFacets`. */
import type {
  Facet,
  FacetStores,
  FacetStoreReport,
} from "../../../../../../plugin/shared/tracker/port.ts";

/** The adapter's own part of `facetStores`. */
export interface CoreFacetReport {
  facets: Partial<
    Record<Facet, Pick<FacetStoreReport, "health" | "detection" | "moveTo">>
  >;
  discovery: FacetStores["discovery"];
}
