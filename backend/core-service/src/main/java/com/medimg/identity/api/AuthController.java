package com.medimg.identity.api;

import java.util.List;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.medimg.identity.application.AuthService;
import com.medimg.identity.application.TokenResponse;
import com.medimg.identity.application.UserDto;
import com.medimg.shared.security.CurrentUser;
import com.medimg.shared.web.ApiException;

import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.GroupSequence;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

@RestController
@RequestMapping("/api/v1")
@Tag(name = "Identity")
class AuthController {

    record LoginRequest(@NotBlank @Size(max = 100) String username, @NotBlank @Size(max = 200) String password) {
    }

    /** {@code newPassword} is checked against the password policy by the service, which tells which rules it breaks. */
    record ChangePasswordRequest(@NotBlank @Size(max = 200) String currentPassword,
                                 @NotBlank @Size(max = 200) String newPassword) {
    }

    /**
     * {@code recoveryHash} (SHA-256 in lower-case hex) is stored with the rotation it asks for.
     * {@code recoverySecrets} are the secrets behind the hashes of the client's earlier unanswered requests, oldest
     * first, to recover a successor whose answer was lost: at most 16, each 32 random bytes as unpadded base64url
     * (43 characters). {@code recoverySecret} is the same for a client that keeps only one; sending both fields is
     * refused. All three are optional, and logout ignores them. The text of a request holds none of its values, so
     * that a log line cannot leak them.
     */
    @GroupSequence({RefreshRequest.class, RefreshRequest.Elements.class})
    record RefreshRequest(@NotBlank @Size(max = 200) String refreshToken,
                          @Pattern(regexp = "[0-9a-f]{64}") String recoveryHash,
                          @Size(min = 43, max = 64) @Pattern(regexp = "[A-Za-z0-9_-]+") String recoverySecret,
                          @Size(max = 16) List<@NotNull(groups = Elements.class)
                                  @Size(min = 43, max = 64, groups = Elements.class)
                                  @Pattern(regexp = "[A-Za-z0-9_-]+", groups = Elements.class) String> recoverySecrets) {

        /**
         * The checks of the list's elements. They run only when everything else, the list's size included, is valid:
         * a list over the limit is one violation, however long it is, so that an unauthenticated request cannot make
         * the server build an error for every element.
         */
        interface Elements {
        }

        @Override
        public String toString() {
            return "RefreshRequest[refreshToken=<redacted>, recoveryHash=<redacted>, recoverySecret=<redacted>, "
                    + "recoverySecrets=<redacted>]";
        }
    }

    private final AuthService auth;

    AuthController(AuthService auth) {
        this.auth = auth;
    }

    /**
     * 429 with {@code Retry-After} and type {@code /problems/too-many-attempts} while too many wrong passwords were
     * tried (the password is then not checked). The address is the real client's: Tomcat has resolved it from
     * {@code X-Forwarded-For} for trusted proxies.
     */
    @PostMapping("/auth/login")
    TokenResponse login(@Valid @RequestBody LoginRequest req, HttpServletRequest request) {
        return auth.login(req.username(), req.password(), request.getRemoteAddr());
    }

    @PostMapping("/auth/refresh")
    TokenResponse refresh(@Valid @RequestBody RefreshRequest req) {
        if (req.recoverySecret() != null && req.recoverySecrets() != null) {
            throw ApiException.badRequest("Send either recoverySecret or recoverySecrets, not both");
        }
        List<String> secrets = req.recoverySecrets() != null ? req.recoverySecrets()
                : req.recoverySecret() != null ? List.of(req.recoverySecret()) : List.of();
        return auth.refresh(req.refreshToken(), req.recoveryHash(), secrets);
    }

    @PostMapping("/auth/logout")
    ResponseEntity<Void> logout(@Valid @RequestBody RefreshRequest req) {
        auth.logout(req.refreshToken());
        return ResponseEntity.noContent().build();
    }

    @GetMapping("/me")
    UserDto me() {
        return auth.me(CurrentUser.id());
    }

    /**
     * 204; 422 with type {@code /problems/wrong-current-password} or {@code /problems/password-policy}; 429 with
     * type {@code /problems/too-many-attempts} after too many wrong current passwords.
     */
    @PostMapping("/me/password")
    ResponseEntity<Void> changePassword(@Valid @RequestBody ChangePasswordRequest req) {
        auth.changePassword(CurrentUser.id(), req.currentPassword(), req.newPassword());
        return ResponseEntity.noContent().build();
    }
}
