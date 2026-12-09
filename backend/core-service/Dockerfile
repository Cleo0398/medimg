# Multi-arch (amd64 / arm64) image for core-service.
FROM eclipse-temurin:21-jdk AS build
WORKDIR /src
COPY gradlew settings.gradle.kts build.gradle.kts ./
COPY gradle gradle
# The jars are downloaded here, in a layer keyed only on the build files above, so a source change reuses them.
# bootJar then runs --offline: a jar missing from this layer fails the build instead of being downloaded.
# gradle/ holds the wrapper (with distributionSha256Sum), the mirror init script and verification-metadata.xml
# (the SHA-256 of every jar, POM and module file): all of them key this layer, and a download whose bytes are
# not in the list stops the build. A new file that decides the dependencies must be added to the COPYs above.
# Jars come from Google's copy of Maven Central first (gradle/central-mirror.init.gradle.kts). Keep the same
# --init-script on both Gradle calls: the offline bootJar finds jars only under the same repositories.
# The -D flags ride out a short Maven Central 429: 5 tries 3+6+12+24 s apart, about 60 s of waiting at most.
# They are internal Gradle settings, checked on Gradle 9.9.3: re-check them when the wrapper is updated.
RUN chmod +x gradlew && ./gradlew --no-daemon --init-script gradle/central-mirror.init.gradle.kts warmDependencies \
    -Dorg.gradle.internal.repository.max.tentatives=5 -Dorg.gradle.internal.repository.initial.backoff=3000
COPY src src
RUN ./gradlew --no-daemon --offline --init-script gradle/central-mirror.init.gradle.kts bootJar -x test && java -Djarmode=tools -jar build/libs/*.jar extract --layers --launcher --destination /app

FROM eclipse-temurin:21-jre
RUN groupadd --system app && useradd --system --gid app --home /app app
WORKDIR /app
COPY --from=build /app/dependencies/ ./
COPY --from=build /app/spring-boot-loader/ ./
COPY --from=build /app/snapshot-dependencies/ ./
COPY --from=build /app/application/ ./
USER app
EXPOSE 8080
# curl ships with the eclipse-temurin (Ubuntu) runtime image.
HEALTHCHECK --interval=15s --timeout=5s --start-period=90s --retries=3 \
    CMD curl -fsS -o /dev/null "http://127.0.0.1:${PORT:-8080}/actuator/health/readiness" || exit 1
ENTRYPOINT ["java", "org.springframework.boot.loader.launch.JarLauncher"]
