plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
android {
    namespace = "com.ghostnet.bletester"
    compileSdk = 36
    defaultConfig {
        applicationId = "com.ghostnet.bletester"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "1.0"
    }
}
