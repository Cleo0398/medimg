package com.medimg.identity.domain;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

class ClientBucketTest {

    @Test
    void anIpv4AddressIsItsOwnBucket() {
        assertThat(ClientBucket.of("203.0.113.7")).isEqualTo("203.0.113.7");
    }

    @Test
    void ipv6AddressesOfOneSixtyFourPrefixShareABucket() {
        assertThat(ClientBucket.of("2001:db8:1:2:aaaa::1")).isEqualTo(ClientBucket.of("2001:db8:1:2:bbbb::9"));
        assertThat(ClientBucket.of("2001:db8:1:3::1")).isNotEqualTo(ClientBucket.of("2001:db8:1:2:aaaa::1"));
    }

    @Test
    void anIpv4MappedIpv6AddressIsTheIpv4() {
        assertThat(ClientBucket.of("::ffff:203.0.113.7")).isEqualTo("203.0.113.7");
    }

    @Test
    void theTwoWritingsOfTheIpv6LoopbackAreOneBucket() {
        assertThat(ClientBucket.of("0:0:0:0:0:0:0:1")).isEqualTo(ClientBucket.of("::1"));
    }

    @Test
    void whateverIsNotAnIpLiteralIsUnknownWithoutAnyLookup() {
        for (String value : new String[] {null, "", "  ", "localhost", "evil.example", "abc", "999.1.1.1",
                "fe80::1%eth0", "1.2.3"}) {
            assertThat(ClientBucket.of(value)).as("value %s", value).isEqualTo("unknown");
        }
    }
}
