export interface TimezoneRequest {
  locale: string;
  zones: string[];
  at: number;
}

export interface TimezoneOption {
  zone: string;
  detail: string;
  offset: string;
  searchable: string;
  formatted: boolean;
}

// Common timezone abbreviations and major city aliases so queries such as "CST", "EST",
// "PST", "JST", "Beijing", or "San Francisco" immediately match the canonical IANA zone.
const TIMEZONE_ALIASES: Record<string, readonly string[]> = {
  UTC: ["UTC", "GMT", "Z", "Coordinated Universal Time", "Greenwich Mean Time"],
  "Etc/UTC": ["UTC", "GMT", "Z", "Coordinated Universal Time"],
  "Etc/GMT": ["GMT", "UTC", "Greenwich Mean Time"],
  "Asia/Shanghai": [
    "CST", "China", "Beijing", "Shenzhen", "Guangzhou", "Chengdu", "Hangzhou", "Wuhan", "Nanjing", "Chongqing", "Tianjin",
    "北京", "上海", "深圳", "广州", "中国标准时间",
  ],
  "Asia/Hong_Kong": ["HKT", "Hong Kong", "香港"],
  "Asia/Taipei": ["CST", "Taipei", "Taiwan", "台北", "台灣", "台湾"],
  "Asia/Tokyo": ["JST", "Tokyo", "Osaka", "Kyoto", "Japan", "東京", "东京", "日本"],
  "Asia/Seoul": ["KST", "Seoul", "Busan", "Korea", "서울", "首尔"],
  "Asia/Singapore": ["SGT", "Singapore", "新加坡"],
  "Asia/Kolkata": ["IST", "India", "Mumbai", "Delhi", "New Delhi", "Bengaluru", "Bangalore", "Chennai", "Hyderabad", "Kolkata"],
  "Asia/Calcutta": ["IST", "India", "Mumbai", "Delhi", "Bengaluru", "Bangalore"],
  "Asia/Dubai": ["GST", "Dubai", "Abu Dhabi", "UAE"],
  "Asia/Bangkok": ["ICT", "Bangkok", "Thailand", "Vietnam", "Ho Chi Minh", "Hanoi"],
  "Asia/Ho_Chi_Minh": ["ICT", "Vietnam", "Ho Chi Minh", "Saigon", "Hanoi"],
  "Asia/Jakarta": ["WIB", "Jakarta", "Indonesia"],
  "Asia/Manila": ["PHT", "Manila", "Philippines"],
  "Asia/Jerusalem": ["IST", "IDT", "Jerusalem", "Tel Aviv", "Israel"],
  "Asia/Riyadh": ["AST", "Riyadh", "Saudi Arabia"],
  "Asia/Kuala_Lumpur": ["MYT", "Kuala Lumpur", "Malaysia"],
  "Europe/London": ["GMT", "BST", "London", "UK", "Britain", "United Kingdom", "伦敦"],
  "Europe/Dublin": ["GMT", "IST", "Dublin", "Ireland"],
  "Europe/Paris": ["CET", "CEST", "Paris", "France", "巴黎"],
  "Europe/Berlin": ["CET", "CEST", "Berlin", "Munich", "Frankfurt", "Germany", "柏林"],
  "Europe/Amsterdam": ["CET", "CEST", "Amsterdam", "Netherlands"],
  "Europe/Madrid": ["CET", "CEST", "Madrid", "Barcelona", "Spain"],
  "Europe/Rome": ["CET", "CEST", "Rome", "Milan", "Italy"],
  "Europe/Zurich": ["CET", "CEST", "Zurich", "Geneva", "Switzerland"],
  "Europe/Stockholm": ["CET", "CEST", "Stockholm", "Sweden"],
  "Europe/Warsaw": ["CET", "CEST", "Warsaw", "Poland"],
  "Europe/Riga": ["EET", "EEST", "Riga", "Latvia"],
  "Europe/Helsinki": ["EET", "EEST", "Helsinki", "Finland"],
  "Europe/Athens": ["EET", "EEST", "Athens", "Greece"],
  "Europe/Istanbul": ["TRT", "Istanbul", "Turkey"],
  "Europe/Moscow": ["MSK", "Moscow", "Russia", "莫斯科"],
  "America/New_York": ["EST", "EDT", "ET", "New York", "NYC", "Boston", "Washington", "Miami", "Atlanta", "Philadelphia", "纽约"],
  "America/Chicago": ["CST", "CDT", "CT", "Chicago", "Dallas", "Houston", "Austin", "芝加哥"],
  "America/Denver": ["MST", "MDT", "MT", "Denver", "Salt Lake City", "Boulder"],
  "America/Phoenix": ["MST", "Phoenix", "Arizona"],
  "America/Los_Angeles": [
    "PST", "PDT", "PT", "Los Angeles", "LA", "San Francisco", "SF", "Silicon Valley", "Seattle", "San Jose", "San Diego", "Portland",
    "旧金山", "洛杉矶", "西雅图",
  ],
  "America/Toronto": ["EST", "EDT", "Toronto", "Ottawa", "Montreal", "Canada"],
  "America/Vancouver": ["PST", "PDT", "Vancouver"],
  "America/Mexico_City": ["CST", "CDT", "Mexico City"],
  "America/Sao_Paulo": ["BRT", "Sao Paulo", "São Paulo", "Rio de Janeiro", "Brazil"],
  "America/Buenos_Aires": ["ART", "Buenos Aires", "Argentina"],
  "America/Anchorage": ["AKST", "AKDT", "Anchorage", "Alaska"],
  "Pacific/Honolulu": ["HST", "Honolulu", "Hawaii"],
  "Australia/Sydney": ["AEST", "AEDT", "Sydney", "Canberra", "悉尼"],
  "Australia/Melbourne": ["AEST", "AEDT", "Melbourne"],
  "Australia/Brisbane": ["AEST", "Brisbane"],
  "Australia/Perth": ["AWST", "Perth"],
  "Pacific/Auckland": ["NZST", "NZDT", "Auckland", "Wellington", "New Zealand"],
  "Africa/Johannesburg": ["SAST", "Johannesburg", "Cape Town"],
  "Africa/Cairo": ["EET", "Cairo", "Egypt"],
};

function aliasSearchText(zone: string): string {
  const aliases = TIMEZONE_ALIASES[zone];
  return aliases ? aliases.join(" ") : "";
}

export function createInitialTimezoneOptions(zones: readonly string[], locale: string): TimezoneOption[] {
  return zones.map((zone) => {
    const aliases = aliasSearchText(zone);
    const searchable = `${zone.replaceAll("_", " ")} ${zone}${aliases ? ` ${aliases}` : ""}`.toLocaleLowerCase(locale);
    return { zone, detail: "", offset: "", searchable, formatted: false };
  });
}

export function formatTimezoneOption(option: TimezoneOption, locale: string, at: number): TimezoneOption {
  if (option.formatted) return option;
  const { zone } = option;
  const label = (language: string, timeZoneName: "longGeneric" | "longOffset") =>
    new Intl.DateTimeFormat(language, { timeZone: zone, timeZoneName })
      .formatToParts(at).find((part) => part.type === "timeZoneName")?.value;
  let detail: string;
  let offset = "";
  try {
    detail = label(locale, "longGeneric") ?? zone;
    offset = (label("en", "longOffset") ?? "").replace("GMT", "UTC");
  } catch {
    detail = zone;
  }
  const aliases = aliasSearchText(zone);
  const searchable = `${zone.replaceAll("_", " ")} ${zone}${aliases ? ` ${aliases}` : ""} ${detail} ${offset}`.toLocaleLowerCase(locale);
  option.detail = detail;
  option.offset = offset;
  option.searchable = searchable;
  option.formatted = true;
  return option;
}

export function describeTimezones({ locale, zones, at }: TimezoneRequest): TimezoneOption[] {
  return createInitialTimezoneOptions(zones, locale).map((option) => formatTimezoneOption(option, locale, at));
}
