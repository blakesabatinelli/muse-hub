// Versions: AGP and Gradle match the Muse Gadget SDK's own Android sample
// (AGP 8.13.2, Gradle 8.13). Chaquopy 17.2 supports AGP 7.3 to 9.5.
plugins {
    id("com.android.application") version "8.13.2" apply false
    id("org.jetbrains.kotlin.android") version "2.2.20" apply false
    id("com.chaquo.python") version "17.2.0" apply false
}
