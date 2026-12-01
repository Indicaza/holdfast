import { usePublicData } from '../Api/publicData.js'
import { AuctionItem, FavoriteStar } from './AuctionParts.jsx'
import { ItemSummary, PriceList } from './AuctionPrices.jsx'
import { ListingState } from './MarketComponents.jsx'
import { formatDateTime } from './marketFormat.js'

// auctionhouse-itemheaderframe: the big icon and name (its tooltip on
// hover) and the favorite star.
export function ItemHeader({ item, variantName = '', isVariant = false, favorite, onFavoritesChange, size = 52 }) {
  const publicData = usePublicData()
  return (
    <div className="ah-item-header">
      <AuctionItem item={item} variantName={variantName && variantName !== item.name ? variantName : ''} isVariant={isVariant} size={size} />
      <span className="ah-spacer" />
      {!publicData ? <FavoriteStar itemId={item.itemId} favorite={favorite} onChange={onFavoritesChange} /> : null}
    </div>
  )
}

// What this house has of the item: the figures, its versions, every price
// level. From one useItemMarket() result.
export function ItemPrices({ market, marketName, onOpenVariant, limit = 0 }) {
  const publicData = usePublicData()
  const { detail, analysis, focusKey, here } = market
  const data = detail.data
  if (!data) return null
  const item = data.item
  return (
    <>
      {here && here.quantity > 0 ? <ItemSummary summary={here} metrics={analysis.data?.metrics} publicData={publicData} /> : (
        <p className="ah-unlisted">
          <ListingState listing={data.listing} observedAt={data.listingObservedAt} note={data.coverage?.note} ageSeconds={data.listingAgeSeconds} />{' '}
          {data.listing === 'listed' && focusKey ? `No price is available for this version on ${marketName}.` : data.listing === 'none_listed' ? `None listed on ${marketName} at the last complete check${data.listingObservedAt ? ` (${formatDateTime(data.listingObservedAt)})` : ''}.`
            : `Not seen on ${marketName} yet. ${data.coverage?.note || ''} Nothing is estimated.`}
        </p>
      )}
      {data.variants.length > 1 || (publicData && !here && data.variants.length) ? (
        <div className="ah-versions">
          <span>Versions here</span>
          <ul>{data.variants.map((entry) => (
            <li key={entry.itemKey}>
              <button type="button" className="ah-button gw-tactile" aria-pressed={entry.itemKey === focusKey}
                onClick={() => onOpenVariant?.({ itemId: item.itemId, itemKey: entry.itemKey === `i:${item.itemId}` ? '' : entry.itemKey, name: entry.variantName || item.name, qualityId: item.qualityId })}>
                {entry.label}<small>{entry.quantity.toLocaleString('en-US')} listed</small>
              </button>
            </li>
          ))}</ul>
        </div>
      ) : null}
      {here && here.quantity > 0 ? <PriceList ladder={data.ladder} points={here.pricePoints || []} limit={limit} /> : null}
    </>
  )
}
