import { PlaceholderIcon } from '../customer/PlaceholderIcon'
import type { Pictures } from './pictures'

/** The round picture of a dish (decoration: its name is beside it). */
export function DishPicture({ id, pictures, size }: { id: number | null; pictures: Pictures; size: number }) {
  const url = id === null ? undefined : pictures.get(id)
  return (
    <span className="mg-photo" aria-hidden="true">
      {url ? <img src={url} alt="" width={size} height={size} loading="lazy" decoding="async" /> : <PlaceholderIcon kind="plate" />}
    </span>
  )
}
