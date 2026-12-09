// Used only by the core image build (Dockerfile). Google's copy of Maven Central comes first, so a
// 429 from Maven Central on a shared CI runner address no longer stops the download; Maven Central
// and the Gradle plugin portal stay as fallbacks for anything the copy does not have yet.
val centralMirror = java.net.URI("https://maven-central.storage-download.googleapis.com/maven2/")

beforeSettings {
    pluginManagement {
        repositories {
            maven { name = "MavenCentralMirror"; url = centralMirror }
            gradlePluginPortal()
        }
    }
}

allprojects {
    repositories {
        maven { name = "MavenCentralMirror"; url = centralMirror }
    }
}
