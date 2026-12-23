package com.medimg.identity.application;

import java.util.UUID;

/** Every session of the user was revoked: the streams the user has open end. */
public record SessionsRevoked(UUID userId) {
}
