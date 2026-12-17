import org.gradle.api.publish.maven.MavenPublication
import org.gradle.api.tasks.bundling.Jar

plugins {
    kotlin("jvm") version "2.1.20"
    `java-library`
    `maven-publish`
    signing
}

group = "com.archwayai.connections"
version = "0.1.0"

repositories { mavenCentral() }

java {
    withSourcesJar()
    withJavadocJar()
}

tasks.withType<Jar>().configureEach {
    metaInf {
        from(layout.projectDirectory.file("LICENSE"), layout.projectDirectory.file("NOTICE"))
    }
}

publishing {
    repositories {
        maven {
            name = "staging"
            url = uri(layout.buildDirectory.dir("staging-repo"))
        }
    }
    publications {
        create<MavenPublication>("release") {
            from(components["java"])
            groupId = "com.archwayai.connections"
            artifactId = "archway-connections-android"
            version = project.version.toString()
            pom {
                name.set("Archway Connections Android SDK")
                description.set("Native Kotlin SDK for Archway Connections")
                url.set("https://github.com/Archway-AI/archway-connections")
                licenses { license { name.set("Apache-2.0"); url.set("https://www.apache.org/licenses/LICENSE-2.0.txt") } }
                developers {
                    developer {
                        id.set("archwayai")
                        name.set("Archway AI")
                    }
                }
                scm {
                    url.set("https://github.com/Archway-AI/archway-connections")
                    connection.set("scm:git:https://github.com/Archway-AI/archway-connections.git")
                    developerConnection.set("scm:git:https://github.com/Archway-AI/archway-connections.git")
                }
            }
        }
    }
}

signing {
    val signingKeyId = (findProperty("signingKeyId") as String?)?.takeUnless { it.isBlank() }
        ?: System.getenv("SIGNING_KEY_ID")?.takeUnless { it.isBlank() }
    val signingKey = (findProperty("signingKey") as String?)?.takeUnless { it.isBlank() }
        ?: System.getenv("SIGNING_KEY")?.takeUnless { it.isBlank() }
    val signingPassword = (findProperty("signingPassword") as String?)?.takeUnless { it.isBlank() }
        ?: System.getenv("SIGNING_PASSWORD")
        ?: ""
    isRequired = signingKey != null
    if (signingKey != null) {
        if (signingKeyId != null) {
            useInMemoryPgpKeys(signingKeyId, signingKey, signingPassword)
        } else {
            useInMemoryPgpKeys(signingKey, signingPassword)
        }
        sign(publishing.publications["release"])
    }
}

dependencies {
    // Android provides org.json. Use the JVM implementation only for compilation and loopback tests.
    compileOnly("org.json:json:20240303")
    testImplementation("org.json:json:20240303")
    testImplementation(kotlin("test-junit5"))
    testRuntimeOnly("org.junit.platform:junit-platform-launcher:1.11.4")
    testRuntimeOnly("org.junit.jupiter:junit-jupiter-engine:5.11.4")
}

tasks.test { useJUnitPlatform() }
