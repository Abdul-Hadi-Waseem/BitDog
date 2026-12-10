/** Headers CDNs most often check, offered first in the header editor. Any other name can be typed. */
export const COMMON_HEADERS = ['Referer', 'Origin', 'User-Agent', 'Authorization', 'Cookie', 'Accept-Language', 'X-Forwarded-For'] as const;

/** A header name as HTTP allows it. */
export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;
