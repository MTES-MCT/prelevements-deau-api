// Le millésime est celui de la fin de campagne (31 octobre, date civile à Paris).
export function getCurrentAgencyCampaignYear(date = new Date()) {
  const parts = new Intl.DateTimeFormat('fr-FR', {timeZone: 'Europe/Paris', year: 'numeric', month: 'numeric'}).formatToParts(date)
  const {year, month} = Object.fromEntries(parts.map(({type, value}) => [type, Number(value)]))
  return month >= 11 ? year + 1 : year
}
