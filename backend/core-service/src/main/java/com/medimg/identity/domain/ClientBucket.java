package com.medimg.identity.domain;

import java.net.Inet6Address;
import java.net.InetAddress;
import java.util.regex.Pattern;

/**
 * The address a sign-in counter is kept for: an IPv4 address as is, an IPv6 address as its /64 prefix (one host
 * usually owns a whole /64), an IPv4-mapped IPv6 address as the IPv4. Anything that is not an IP literal is
 * {@code unknown}; it is never resolved, so a hostile value cannot trigger a DNS lookup.
 */
public final class ClientBucket {

    public static final String UNKNOWN = "unknown";

    private static final Pattern IPV4 = Pattern.compile("\\d{1,3}(\\.\\d{1,3}){3}");
    private static final Pattern IPV6_CHARS = Pattern.compile("[0-9a-fA-F:.]+");

    private ClientBucket() {
    }

    public static String of(String remoteAddr) {
        if (remoteAddr == null) {
            return UNKNOWN;
        }
        String value = remoteAddr.strip();
        boolean v4 = IPV4.matcher(value).matches();
        boolean v6 = value.indexOf(':') >= 0 && IPV6_CHARS.matcher(value).matches();
        if (!v4 && !v6) {
            return UNKNOWN;
        }
        try {
            // Only digits, hex letters, ':' and '.' get here: a literal, so no name lookup happens.
            InetAddress address = InetAddress.getByName(value);
            if (address instanceof Inet6Address v6Address) {
                byte[] b = v6Address.getAddress();
                StringBuilder prefix = new StringBuilder();
                for (int group = 0; group < 4; group++) {
                    if (group > 0) {
                        prefix.append(':');
                    }
                    prefix.append(Integer.toHexString(((b[group * 2] & 0xff) << 8) | (b[group * 2 + 1] & 0xff)));
                }
                return prefix.append("::/64").toString();
            }
            return address.getHostAddress();
        } catch (Exception e) {
            return UNKNOWN;
        }
    }
}
