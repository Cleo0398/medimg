plugins {
    java
    jacoco
    id("org.springframework.boot") version "4.2.0"
    id("io.spring.dependency-management") version "1.1.7"
}

group = "com.medimg"
version = "0.1.0-SNAPSHOT"

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(21)
    }
}

repositories {
    mavenCentral()
}

val awsSdkVersion = "2.60.0"
val springdocVersion = "3.2.1"
val archunitVersion = "1.5.1"
val openHtmlToPdfVersion = "1.2.4"

dependencies {
    implementation("org.springframework.boot:spring-boot-starter-actuator")
    implementation("org.springframework.boot:spring-boot-starter-aspectj")
    implementation("org.springframework.boot:spring-boot-starter-data-jpa")
    implementation("org.springframework.boot:spring-boot-starter-data-redis")
    implementation("org.springframework.boot:spring-boot-starter-flyway")
    implementation("org.springframework.boot:spring-boot-starter-security")
    implementation("org.springframework.boot:spring-boot-starter-security-oauth2-resource-server")
    implementation("org.springframework.boot:spring-boot-starter-validation")
    implementation("org.springframework.boot:spring-boot-starter-webmvc")
    implementation("org.flywaydb:flyway-database-postgresql")
    implementation("org.springdoc:springdoc-openapi-starter-webmvc-ui:$springdocVersion")

    implementation(platform("software.amazon.awssdk:bom:$awsSdkVersion"))
    implementation("software.amazon.awssdk:s3")
    implementation("software.amazon.awssdk:url-connection-client")

    // Report PDFs: HTML template (Thymeleaf, version from the Spring Boot BOM) rendered by openhtmltopdf (Apache PDFBox 3)
    implementation("org.thymeleaf:thymeleaf")
    implementation("io.github.openhtmltopdf:openhtmltopdf-pdfbox:$openHtmlToPdfVersion")
    implementation("org.apache.commons:commons-collections4:4.5.0")

    compileOnly("org.projectlombok:lombok")
    runtimeOnly("org.postgresql:postgresql")
    annotationProcessor("org.projectlombok:lombok")
    annotationProcessor("org.springframework.boot:spring-boot-configuration-processor")

    testImplementation("org.springframework.boot:spring-boot-starter-data-jpa-test")
    testImplementation("org.springframework.boot:spring-boot-starter-security-test")
    testImplementation("org.springframework.boot:spring-boot-starter-webmvc-test")
    testImplementation("org.springframework.boot:spring-boot-testcontainers")
    testImplementation("org.testcontainers:testcontainers-junit-jupiter")
    testImplementation("org.testcontainers:testcontainers-postgresql")
    testImplementation("com.tngtech.archunit:archunit-junit5:$archunitVersion")
    testImplementation("org.awaitility:awaitility")
    testCompileOnly("org.projectlombok:lombok")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    testAnnotationProcessor("org.projectlombok:lombok")
}

tasks.withType<JavaCompile> {
    options.compilerArgs.add("-parameters")
}

tasks.withType<Test> {
    useJUnitPlatform()
    finalizedBy(tasks.jacocoTestReport)
}

tasks.jacocoTestReport {
    reports { xml.required = true; html.required = true }
}

// Coverage gate for the whole module, with no exclusions. The floor agreed for the project is 70 % of lines;
// this gate sits about 6 points under the coverage measured when it was added (96.5 % lines, 86.9 % branches),
// so a real drop fails the build while normal changes do not. Written once: the CI summary reads these values
// from build/reports/jacoco/gate.properties, which the verification task writes.
val coverageMinimum = mapOf("LINE" to "0.90", "BRANCH" to "0.80")
val gateFile = layout.buildDirectory.file("reports/jacoco/gate.properties")

tasks.jacocoTestCoverageVerification {
    mustRunAfter(tasks.jacocoTestReport) // so the XML report exists even when the gate fails
    violationRules {
        rule { // element BUNDLE (the default): the whole module
            coverageMinimum.forEach { (name, minimum) ->
                limit {
                    counter = name
                    value = "COVEREDRATIO"
                    this.minimum = minimum.toBigDecimal()
                }
            }
        }
    }
    val gateValues = coverageMinimum.entries.joinToString("\n") { "${it.key}=${it.value}" }
    doFirst {
        gateFile.get().asFile.apply {
            parentFile.mkdirs()
            writeText(gateValues)
        }
    }
}

// Part of `check` (so CI's `./gradlew build` runs it), not of `test`: a targeted `test --tests ...` skips it.
tasks.check { dependsOn(tasks.jacocoTestCoverageVerification) }

// Downloads the jars compileJava and bootJar need, so the Docker image can build its sources with --offline.
tasks.register("warmDependencies") {
    description = "Downloads every jar compileJava and bootJar need (used by the Docker image's dependency layer)."
    val jars = files(listOf("compileClasspath", "annotationProcessor", "runtimeClasspath", "productionRuntimeClasspath")
        .map { configurations.named(it) })
    inputs.files(jars).withPropertyName("jars") // fingerprinting the inputs resolves (downloads) every file
    doLast { logger.lifecycle("warmDependencies: ${jars.files.size} files cached") }
}
