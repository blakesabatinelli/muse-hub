import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("com.chaquo.python")
}

android {
    namespace = "home.musehub"
    compileSdk = 35

    defaultConfig {
        applicationId = "home.musehub"
        // Fire OS 7 is Android 9 (API 28) and Fire OS 8 is Android 11 (API 30).
        minSdk = 26
        // 30 on purpose: this is a sideloaded appliance app for Fire OS 8 and
        // older, and newer targets only add restrictions it would have to
        // work around (microphone services started at boot, Bluetooth runtime
        // permissions).
        targetSdk = 30
        versionCode = 26
        versionName = "0.14.0"
        ndk {
            // Fire HD 8 tablets run a 32-bit or a 64-bit userland depending on
            // the generation; ship both.
            abiFilters += listOf("armeabi-v7a", "arm64-v8a")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    lint {
        abortOnError = false
        checkReleaseBuilds = false
        disable += "ExpiredTargetSdkVersion"
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

chaquopy {
    defaultConfig {
        // 3.11 is the newest Python that Chaquopy builds for 32-bit ARM.
        version = "3.11"
        // Chaquopy needs a Python 3.11 on the build machine. build.sh finds
        // one and passes it here; otherwise python3.11 must be on the PATH.
        System.getenv("HUB_BUILD_PYTHON")?.takeIf { it.isNotBlank() }?.let { buildPython(it) }
        pip {
            // What musegadget needs, plus time zone data for calendars.
            install("cryptography")
            install("websockets>=13")
            install("tzdata")
        }
    }
}

dependencies {
    // On-device wake phrase recognition.
    implementation("com.alphacephei:vosk-android:0.3.47@aar")
    implementation("net.java.dev.jna:jna:5.13.0@aar")
    testImplementation("junit:junit:4.13.2")
}
