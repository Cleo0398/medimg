package com.medimg.architecture;

import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses;
import static com.tngtech.archunit.library.dependencies.SlicesRuleDefinition.slices;

import java.util.List;

import com.medimg.shared.messaging.StreamPublisher;
import com.tngtech.archunit.core.domain.JavaClass;
import com.tngtech.archunit.core.importer.ImportOption;
import com.tngtech.archunit.junit.AnalyzeClasses;
import com.tngtech.archunit.junit.ArchTest;
import com.tngtech.archunit.lang.ArchRule;
import com.tngtech.archunit.lang.CompositeArchRule;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Metrics;

/**
 * Modular-monolith rules: modules use each other only through their application layer, the shared kernel depends
 * on no module, and module dependencies are free of cycles.
 */
@AnalyzeClasses(packages = "com.medimg", importOptions = ImportOption.DoNotIncludeTests.class)
class ModuleBoundariesTest {

    private static final List<String> MODULES = List.of("identity", "patient", "imaging", "annotation", "prediction",
            "report", "sample", "audit", "dashboard", "operations", "workers");

    /** Read models: they read the tables (and Redis keys) of other modules, never their classes. */
    private static final List<String> READ_MODELS = List.of("dashboard", "operations");

    /** Other modules may only use a module's {@code application} package (services, ports, DTOs). */
    @ArchTest
    static final ArchRule modulesOnlyTalkThroughApplicationLayer = CompositeArchRule.of(
            MODULES.stream().map(m -> noClasses()
                    .that().resideOutsideOfPackage("com.medimg." + m + "..")
                    .should().dependOnClassesThat().resideInAnyPackage(
                            "com.medimg." + m + ".api..",
                            "com.medimg." + m + ".domain..",
                            "com.medimg." + m + ".infrastructure..")
                    .as("only module '" + m + "' may use its api/domain/infrastructure"))
                    .map(ArchRule.class::cast).toList());

    @ArchTest
    static final ArchRule sharedKernelIsIndependent = noClasses()
            .that().resideInAPackage("com.medimg.shared..")
            .should().dependOnClassesThat().resideInAnyPackage(
                    MODULES.stream().map(m -> "com.medimg." + m + "..").toArray(String[]::new));

    @ArchTest
    static final ArchRule domainIsInnermost = noClasses()
            .that().resideInAPackage("..domain..")
            .should().dependOnClassesThat().resideInAnyPackage("..api..", "..application..", "..infrastructure..");

    @ArchTest
    static final ArchRule applicationDoesNotDependOnWebLayer = noClasses()
            .that().resideInAPackage("..application..")
            .should().dependOnClassesThat().resideInAPackage("..api..");

    /** Streams are written only by the outbox relay, so every published message is backed by a committed outbox row. */
    @ArchTest
    static final ArchRule onlyTheOutboxRelayPublishesToStreams = noClasses()
            .that().resideOutsideOfPackages("com.medimg.shared.outbox..", "com.medimg.shared.messaging..")
            .should().dependOnClassesThat().areAssignableTo(StreamPublisher.class);

    /**
     * The dashboard and the operations (resources) page are read models: they aggregate the tables of the other
     * modules in SQL and use none of their classes, so that no module depends on them nor they on it.
     */
    @ArchTest
    static final ArchRule readModelsUseNoOtherModule = CompositeArchRule.of(READ_MODELS.stream()
            .map(r -> noClasses()
                    .that().resideInAPackage("com.medimg." + r + "..")
                    .should().dependOnClassesThat().resideInAnyPackage(MODULES.stream().filter(m -> !m.equals(r))
                            .map(m -> "com.medimg." + m + "..").toArray(String[]::new))
                    .as("read model '" + r + "' uses no other module"))
            .map(ArchRule.class::cast).toList());

    @ArchTest
    static final ArchRule nobodyDependsOnAReadModel = CompositeArchRule.of(READ_MODELS.stream()
            .map(r -> noClasses()
                    .that().resideOutsideOfPackage("com.medimg." + r + "..")
                    .should().dependOnClassesThat().resideInAPackage("com.medimg." + r + "..")
                    .as("no module depends on read model '" + r + "'"))
            .map(ArchRule.class::cast).toList());

    /** Meters are defined in one place, so their names and label keys stay within what is documented and checked. */
    @ArchTest
    static final ArchRule onlySharedMetricsRegistersMeters = noClasses()
            .that().resideOutsideOfPackage("com.medimg.shared.metrics..")
            .should().dependOnClassesThat(JavaClass.Predicates.assignableTo(MeterRegistry.class)
                    .or(JavaClass.Predicates.equivalentTo(Metrics.class)));

    @ArchTest
    static final ArchRule noCyclesBetweenModules = slices().matching("com.medimg.(*)..").should().beFreeOfCycles();
}
